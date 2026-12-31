import * as Array from "effect/Array"
import * as Boolean from "effect/Boolean"
import * as Effect from "effect/Effect"
import * as Equal from "effect/Equal"
import * as Match from "effect/Match"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import type { CleanupOptions } from "../core/Cleanup.ts"
import { Conflict, Invalid, NotFound } from "../core/Errors.ts"
import * as Model from "../core/Model.ts"
import type * as Store from "../core/Store.ts"
import * as Telemetry from "../core/Telemetry.ts"
import * as Time from "../core/Time.ts"
import * as Family from "./Family.ts"
import * as Queries from "./Queries.ts"
import * as Records from "./Records.ts"

const stateConflict = () => Effect.fail(new Conflict({ reason: "state" }))

export const cancel = Effect.fnUntraced(function* (storage: Records.Storage, row: Model.Row, now: number) {
  return yield* Match.value(row.state).pipe(
    Match.whenOr(Model.terminal, "CancelRequested", () => Effect.succeed(row)),
    Match.orElse(() =>
      Option.match(Option.fromNullishOr(row.details.family), {
        onSome: (family) => Family.stop(storage, row, family, "Cancelled", now),
        onNone: () =>
          Records.save(
            storage,
            row,
            Boolean.match(row.leaseUntil !== null, {
              onTrue: () => ({ ...row, state: "CancelRequested" as const }),
              onFalse: () => Records.terminal(row, "Cancelled", now)
            }),
            now,
            "Cancelled"
          )
      })
    )
  )
})

const resume = (storage: Records.Storage, row: Model.Row, now: number) =>
  Match.value(row.state).pipe(
    Match.when("PauseRequested", () =>
      Records.save(storage, row, { ...row, state: "Running" }, now, "Resumed")
    ),
    Match.when("Paused", () =>
      Option.match(Option.fromNullishOr(row.details.family), {
        onSome: (family) =>
          Boolean.match(row.deadline !== null && now >= row.deadline, {
            onTrue: () => Family.stop(storage, row, family, "Expired", now),
            onFalse: () =>
              storage.client
                .wake(now)
                .pipe(Effect.andThen(() => Family.update(storage, row, family, now, "WaitingForChildren")))
          }),
        onNone: () =>
          Records.save(
            storage,
            row,
            Records.ready(row, now, row.availableAt, row.details.pausedFrom === "Retrying"),
            now,
            "Resumed"
          )
      })
    ),
    Match.orElse(stateConflict)
  )

const pause = (storage: Records.Storage, row: Model.Row, now: number) =>
  Match.value(row.state).pipe(
    Match.whenOr("Paused", "PauseRequested", () => Effect.succeed(row)),
    Match.whenOr(Model.terminal, "CancelRequested", stateConflict),
    Match.when("Running", () =>
      Records.save(storage, row, { ...row, state: "PauseRequested" }, now, "Paused")
    ),
    Match.orElse(() => Records.save(storage, row, Records.pause(row), now, "Paused"))
  )

const reschedule = Effect.fnUntraced(function* (
  storage: Records.Storage,
  row: Model.Row,
  now: number,
  schedule: Time.Schedule
) {
  yield* Effect.when(
    stateConflict(),
    Effect.succeed(
      row.parentId !== null ||
        row.details.family !== null ||
        (!Model.ready(row.state) && row.state !== "Paused")
    )
  )

  const at = yield* Time.scheduledAt(schedule, now)

  yield* Effect.when(
    Effect.fail(new Invalid({ field: "deadline" })),
    Effect.succeed(row.deadline !== null && Math.max(now, at) >= row.deadline)
  )

  const next = Boolean.match(row.state === "Paused", {
    onTrue: () => ({ ...row, availableAt: at }),
    onFalse: () => Records.ready(row, now, at)
  })

  return yield* Records.save(storage, row, next, now, "Rescheduled")
})

export const changeRun = Effect.fnUntraced(function* (
  storage: Records.Storage,
  address: Model.Address | string,
  command: Model.Command,
  revision: number | null = null
) {
  const id = Match.value(address).pipe(
    Match.when(Match.string, (id) => id),
    Match.orElse((address) => address.id)
  )

  const locked = yield* Family.lock(storage.queries, id, "update").pipe(
    Effect.filterOrFail(
      (value) => value !== undefined,
      () => new NotFound()
    )
  )

  yield* Effect.when(
    Effect.fail(new NotFound()),
    Effect.succeed(
      typeof address !== "string" && Model.identity(locked.entry.row) !== Model.identity(address)
    )
  )

  yield* Effect.when(
    Effect.fail(new Conflict({ reason: "revision" })),
    Effect.succeed(revision !== null && locked.entry.row.revision !== revision)
  )

  const now = yield* Queries.now
  const { row } = locked.entry

  const next = yield* Match.value(command).pipe(
    Match.tag("Pause", () => pause(storage, row, now)),
    Match.tag("Resume", () => resume(storage, row, now)),
    Match.tag("Reschedule", (request) => reschedule(storage, row, now, request.schedule)),
    Match.tag("Cancel", () => cancel(storage, row, now)),
    Match.tag("Retry", (request) => Family.retry(storage, locked.entry, request.failedChildren, now)),
    Match.exhaustive
  )

  yield* Effect.when(
    Family.account(storage, locked.parent, next, now),
    Effect.succeed(next.id === row.id && next.revision !== row.revision)
  )

  return Model.status(next)
})

const cursor = (entries: ReadonlyArray<Queries.Entry>, more: boolean) =>
  Array.last(entries).pipe(
    Option.filter(() => more),
    Option.map((entry) => entry.sequence),
    Option.getOrNull
  )

const checkedWrite = Effect.fnUntraced(function* (write: Queries.Query<boolean>) {
  yield* write.pipe(Effect.filterOrFail((written) => written, Queries.writeError))
})

export const make = (
  storage: Records.Storage
): Pick<
  Store.Service,
  | "submit"
  | "transaction"
  | "defaultMode"
  | "read"
  | "exists"
  | "events"
  | "list"
  | "change"
  | "cleanup"
  | "notifications"
  | "delivery"
  | "acknowledge"
  | "release"
> => {
  const { client, queries: q } = storage

  const cleanupExpired = Effect.fnUntraced(function* (options: CleanupOptions) {
    const { limit, after = 0 } = options
    const now = yield* Queries.now
    const expired = yield* q.find({ purge: now, lock: "skip", limit, after })

    const removed = yield* Effect.reduce(
      expired,
      () => 0,
      Effect.fnUntraced(function* (count, { row }) {
        const members = yield* q.members(row.id)

        yield* Effect.when(
          Effect.fail(Queries.corrupt()),
          Effect.succeed(
            row.details.signal !== null ||
              members.length !== (row.details.family?.total ?? 0) ||
              Array.some(
                members,
                (member, index) => member.position !== index || !Model.terminal(member.state)
              )
          )
        )

        const retained = Array.some(members, (member) => member.cleanupAt === null || member.cleanupAt > now)

        const release = yield* Boolean.match(retained, {
          onTrue: () => Effect.succeed(false),
          onFalse: () =>
            Option.match(Option.fromNullishOr(storage.cleanup), {
              onNone: () => Effect.succeed(true),
              onSome: (cleanup) =>
                Telemetry.invoke(
                  cleanup({
                    root: Model.status(row),
                    children: Array.map(members, (member) => member.id),
                    observedAt: now
                  })
                ).pipe(Effect.map((decision) => decision === "release"))
            })
        })

        return yield* Boolean.match(release, {
          onFalse: () => Effect.succeed(count),
          onTrue: () => checkedWrite(q.remove(row)).pipe(Effect.as(count + 1))
        })
      })
    )

    yield* q.pruneMeters(now, limit)

    return {
      removed,
      retained: expired.length - removed,
      next: cursor(expired, expired.length === limit)
    }
  })

  const readDelivery = Effect.fnUntraced(function* (id: string) {
    const entry = yield* Records.byId(q, id)

    return yield* Option.match(Option.fromNullishOr(entry?.row), {
      onNone: () => Effect.undefined,
      onSome: (row) =>
        Option.match(
          Option.fromNullishOr(row.details.signal).pipe(Option.filter(() => Model.terminal(row.state))),
          {
            onNone: () => Effect.undefined,
            onSome: (token) =>
              Effect.succeed(Model.receipt(row)).pipe(
                Effect.filterOrFail(Schema.is(Model.Receipt), Queries.corrupt),
                Effect.map((receipt) => ({ notification: { id, token, state: row.state }, receipt }))
              )
          }
        )
    })
  })

  const releaseRun = Effect.fnUntraced(function* (
    address: Model.Address,
    token: string,
    receipt: Model.Receipt | null
  ) {
    const entry = yield* Records.byId(q, address.id, "update")

    yield* Option.match(
      Option.fromNullishOr(entry?.row).pipe(Option.filter((row) => row.details.signal !== null)),
      {
        onNone: () => Effect.void,
        onSome: (row) =>
          Effect.gen(function* () {
            yield* Effect.when(
              Effect.fail(Queries.corrupt()),
              Effect.succeed(
                row.details.signal !== token ||
                  Model.identity(row) !== Model.identity(address) ||
                  row.parentId !== null ||
                  (receipt !== null && !Equal.equals(receipt, Model.receipt(row)))
              )
            )

            const unpinned = { ...row, details: { ...row.details, signal: null } }

            yield* Boolean.match(Model.terminal(row.state), {
              onTrue: () =>
                Effect.gen(function* () {
                  yield* q.acknowledge({ id: row.id, token, state: row.state })
                  const cleanupAt = Records.cleanupAt(unpinned, row.state, row.updatedAt)
                  yield* checkedWrite(q.update(row, { ...unpinned, cleanupAt }, false))
                }),
              onFalse: () =>
                Effect.gen(function* () {
                  yield* Effect.when(Effect.fail(Queries.corrupt()), Effect.succeed(receipt !== null))
                  yield* checkedWrite(q.update(row, unpinned, false))
                  yield* cancel(storage, unpinned, yield* Queries.now)
                })
            })
          })
      }
    )
  })

  const submit: Store.Service["submit"] = (mode, prepare) =>
    client[mode](
      Effect.gen(function* () {
        const now = yield* Queries.now
        const submission = yield* prepare(now)
        const result = yield* Records.submit(storage, submission, now)

        return { id: result.row.id, submission: result.submission }
      })
    )

  const read: Store.Service["read"] = (address) =>
    client.standalone(Effect.map(Records.lookup(q, address), (entry) => entry.row))

  const exists: Store.Service["exists"] = (address) =>
    client.standalone(
      Boolean.match(Schema.is(Model.Id)(address.id), {
        onTrue: () => q.exists(address),
        onFalse: () => Effect.succeed(false)
      })
    )

  const events: Store.Service["events"] = (address, after) =>
    client.standalone(Effect.andThen(Records.lookup(q, address), q.events(address.id, after, 100)))

  const list: Store.Service["list"] = Effect.fnUntraced(function* (filter, after) {
    const entries = yield* q.find({ ...filter, after, limit: 101 })
    const page = Array.take(entries, 100)

    return {
      items: Array.map(page, (entry) => Model.status(entry.row)),
      next: cursor(page, entries.length > 100)
    }
  })

  const change: Store.Service["change"] = (address, command) =>
    client.standalone(changeRun(storage, address, command))

  const cleanup: Store.Service["cleanup"] = (options) => client.standalone(cleanupExpired(options))

  const notifications: Store.Service["notifications"] = (limit, after) =>
    client.standalone(q.notifications(limit, after))

  const delivery: Store.Service["delivery"] = (id) => client.standalone(readDelivery(id))

  const acknowledge: Store.Service["acknowledge"] = (notification) =>
    client.standalone(q.acknowledge(notification))

  const release: Store.Service["release"] = (address, token, receipt) =>
    client.standalone(releaseRun(address, token, receipt))

  return {
    defaultMode: client.defaultMode,
    transaction: client.transaction,
    submit,
    read,
    exists,
    events,
    list,
    change,
    cleanup,
    notifications,
    delivery,
    acknowledge,
    release
  }
}
