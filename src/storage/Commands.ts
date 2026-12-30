import { Effect, Equal, Match, Schema } from "effect"
import type { CleanupOptions } from "../core/Cleanup.js"
import { Conflict, Invalid, NotFound } from "../core/Errors.js"
import * as Model from "../core/Model.js"
import type * as Store from "../core/Store.js"
import * as Telemetry from "../core/Telemetry.js"
import * as Time from "../core/Time.js"
import * as Family from "./Family.js"
import * as Queries from "./Queries.js"
import * as Records from "./Records.js"

export const cancel = Effect.fnUntraced(function* (storage: Records.Storage, row: Model.Row, now: number) {
  if (Model.terminal(row.state) || row.state === "CancelRequested") {
    return row
  }

  if (row.details.family) {
    return yield* Family.stop(storage, row, row.details.family, "Cancelled", now)
  }

  const next =
    row.leaseUntil !== null
      ? { ...row, state: "CancelRequested" as const }
      : Records.terminal(row, "Cancelled", now)

  return yield* Records.save(storage, row, next, now, "Cancelled")
})

const resume = Effect.fnUntraced(function* (storage: Records.Storage, row: Model.Row, now: number) {
  if (row.state === "PauseRequested") {
    return yield* Records.save(storage, row, { ...row, state: "Running" }, now, "Resumed")
  }

  if (row.state !== "Paused") {
    return yield* new Conflict({ reason: "state" })
  }

  if (row.details.family) {
    if (row.deadline !== null && now >= row.deadline) {
      return yield* Family.stop(storage, row, row.details.family, "Expired", now)
    }

    yield* storage.client.wake(now)

    return yield* Family.update(storage, row, row.details.family, now, "WaitingForChildren")
  }

  const next = Records.ready(row, now, row.availableAt, row.details.pausedFrom === "Retrying")

  return yield* Records.save(storage, row, next, now, "Resumed")
})

const pause = Effect.fnUntraced(function* (storage: Records.Storage, row: Model.Row, now: number) {
  if (row.state === "Paused" || row.state === "PauseRequested") {
    return row
  }

  if (Model.terminal(row.state) || row.state === "CancelRequested") {
    return yield* new Conflict({ reason: "state" })
  }

  const next = row.state === "Running" ? { ...row, state: "PauseRequested" as const } : Records.pause(row)

  return yield* Records.save(storage, row, next, now, "Paused")
})

const reschedule = Effect.fnUntraced(function* (
  storage: Records.Storage,
  row: Model.Row,
  now: number,
  schedule: Time.Schedule
) {
  if (
    row.parentId !== null ||
    row.details.family !== null ||
    (!Model.ready(row.state) && row.state !== "Paused")
  ) {
    return yield* new Conflict({ reason: "state" })
  }

  const at = yield* Time.scheduledAt(schedule, now)

  if (row.deadline !== null && Math.max(now, at) >= row.deadline) {
    return yield* new Invalid({ field: "deadline" })
  }

  const next = row.state === "Paused" ? { ...row, availableAt: at } : Records.ready(row, now, at)

  return yield* Records.save(storage, row, next, now, "Rescheduled")
})

export const change = Effect.fnUntraced(function* (
  storage: Records.Storage,
  address: Model.Address | string,
  command: Model.Command,
  revision: number | null = null
) {
  const locked = yield* Family.lock(
    storage.queries,
    typeof address === "string" ? address : address.id,
    "update"
  )

  if (
    !locked ||
    (typeof address !== "string" && Model.identity(locked.entry.row) !== Model.identity(address))
  ) {
    return yield* new NotFound()
  }

  if (revision !== null && locked.entry.row.revision !== revision) {
    return yield* new Conflict({ reason: "revision" })
  }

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

  if (next.id === row.id && next.revision !== row.revision) {
    yield* Family.account(storage, locked.parent, next, now)
  }

  return Model.status(next)
})

export const make = (
  storage: Records.Storage
): Pick<
  Store.Service,
  | "submit"
  | "transaction"
  | "defaultMode"
  | "read"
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

  const cleanup = Effect.fnUntraced(function* (options: CleanupOptions) {
    const { limit, after = 0 } = options
    const now = yield* Queries.now
    const expired = yield* q.find({ purge: now, lock: "skip", limit, after })
    let removed = 0

    for (const entry of expired) {
      const row = entry.row
      const members = yield* q.members(row.id)

      if (
        row.details.signal !== null ||
        members.length !== (row.details.family?.total ?? 0) ||
        members.some((member, index) => member.position !== index || !Model.terminal(member.state))
      ) {
        return yield* Queries.corrupt()
      }

      if (members.some((member) => member.cleanupAt === null || member.cleanupAt > now)) {
        continue
      }

      if (storage.cleanup) {
        const decision = yield* Telemetry.invoke(
          storage.cleanup({
            root: Model.status(row),
            children: members.map((member) => member.id),
            observedAt: now
          })
        )

        if (decision !== "release") {
          continue
        }
      }

      if (!(yield* q.remove(row))) {
        return yield* Queries.writeError()
      }

      removed++
    }

    yield* q.pruneMeters(now, limit)

    return {
      removed,
      retained: expired.length - removed,
      next: expired.length === limit ? (expired.at(-1)?.sequence ?? null) : null
    }
  })

  const delivery = Effect.fnUntraced(function* (id: string) {
    const entry = yield* Records.byId(q, id)

    if (!entry || entry.row.details.signal === null || !Model.terminal(entry.row.state)) {
      return undefined
    }

    const row = entry.row
    const receipt = Model.receipt(row)

    if (!Schema.is(Model.Receipt)(receipt)) {
      return yield* Queries.corrupt()
    }

    return { notification: { id, token: entry.row.details.signal, state: row.state }, receipt }
  })

  const release = Effect.fnUntraced(function* (
    address: Model.Address,
    token: string,
    receipt: Model.Receipt | null
  ) {
    const entry = yield* Records.byId(q, address.id, "update")

    if (!entry || entry.row.details.signal === null) {
      return
    }

    const row = entry.row

    if (
      row.details.signal !== token ||
      Model.identity(row) !== Model.identity(address) ||
      row.parentId !== null ||
      (receipt !== null && !Equal.equals(receipt, Model.receipt(row)))
    ) {
      return yield* Queries.corrupt()
    }

    const unpinned = { ...row, details: { ...row.details, signal: null } }

    if (Model.terminal(row.state)) {
      yield* q.acknowledge({ id: row.id, token, state: row.state })
      const cleanupAt = Records.cleanupAt(unpinned, row.state, row.updatedAt)

      if (!(yield* q.update(row, { ...unpinned, cleanupAt }, false))) {
        return yield* Queries.writeError()
      }

      return
    }

    if (receipt !== null) {
      return yield* Queries.corrupt()
    }

    if (!(yield* q.update(row, unpinned, false))) {
      return yield* Queries.writeError()
    }

    yield* cancel(storage, unpinned, yield* Queries.now)
  })

  return {
    defaultMode: client.defaultMode,
    transaction: client.transaction,
    submit: (mode, prepare) =>
      client[mode](
        Effect.gen(function* () {
          const now = yield* Queries.now
          const submission = yield* prepare(now)
          const row = yield* Records.submit(storage, submission, now)

          return row.id
        })
      ),
    read: (address) => client.standalone(Effect.map(Records.lookup(q, address), (entry) => entry.row)),
    events: (address, after) =>
      client.standalone(Effect.andThen(Records.lookup(q, address), q.events(address.id, after, 100))),
    list: Effect.fnUntraced(function* (filter, after) {
      const entries = yield* q.find({ ...filter, after, limit: 101 })
      const page = entries.slice(0, 100)

      return {
        items: page.map((entry) => Model.status(entry.row)),
        next: entries.length > 100 ? (page.at(-1)?.sequence ?? null) : null
      }
    }),
    change: (address, command) => client.standalone(change(storage, address, command)),
    cleanup: (options) => client.standalone(cleanup(options)),
    notifications: (limit, after) => client.standalone(q.notifications(limit, after)),
    delivery: (id) => client.standalone(delivery(id)),
    acknowledge: (notification) => client.standalone(q.acknowledge(notification)),
    release: (address, token, receipt) => client.standalone(release(address, token, receipt))
  }
}
