import * as Array from "effect/Array"
import * as Boolean from "effect/Boolean"
import * as Effect from "effect/Effect"
import * as Match from "effect/Match"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { Conflict } from "../core/Errors.ts"
import * as Model from "../core/Model.ts"
import { canonicalText } from "../internal/codec/CanonicalJson.ts"
import * as Queries from "./Queries.ts"
import * as Records from "./Records.ts"

const children = (q: Queries.Service, id: string) => q.find({ parentId: id, limit: 1_001 })

/** A ticket already identifies the parent to lock first. Only the locked rows authorize writes. */
export const lockTicket = Effect.fnUntraced(function* (
  q: Queries.Service,
  { id, parentId }: Pick<Model.Row, "id" | "parentId">,
  mode: Queries.Lock
) {
  const lockEntry = Effect.fnUntraced(function* (parent?: Model.Row) {
    const entry = yield* Records.byId(q, id, mode)

    return Option.fromNullishOr(entry).pipe(
      Option.filter((candidate) => candidate.row.parentId === parentId),
      Option.map((entry) => ({ entry, parent })),
      Option.getOrUndefined
    )
  })

  return yield* Option.match(Option.fromNullishOr(parentId), {
    onNone: () => lockEntry(),
    onSome: (id) =>
      Effect.gen(function* () {
        const parent = yield* Records.byId(q, id, mode)

        return yield* Option.match(Option.fromNullishOr(parent), {
          onNone: () => Effect.undefined,
          onSome: (entry) => lockEntry(entry.row)
        })
      })
  })
})

/** Recovery and cancellation start with only the run ID. */
export const lock = Effect.fnUntraced(function* (q: Queries.Service, id: string, mode: Queries.Lock) {
  const found = yield* Records.byId(q, id)

  return yield* Option.match(Option.fromNullishOr(found), {
    onNone: () => Effect.undefined,
    onSome: ({ row }) => lockTicket(q, row, mode)
  })
})

const decode = Schema.decodeEffect(Schema.fromJsonString(Schema.Json))
const outcome = Model.ChildResult<Schema.Json, Schema.Json>()

const validate = (valid: boolean) => Effect.when(Effect.fail(Queries.corrupt()), Effect.succeed(!valid))

const aggregate = Effect.fnUntraced(function* (q: Queries.Service, parent: Model.Row, family: Model.Family) {
  const entries = yield* children(q, parent.id)

  yield* validate(entries.length === family.total)

  const [, sized] = Array.mapAccum(entries, 0, (size, { row }) => {
    const bytes = size + (row.details.result?.length ?? 0)

    return [bytes, { row, bytes }]
  })

  const results = yield* Effect.forEach(
    sized,
    Effect.fnUntraced(function* ({ row, bytes }, index) {
      yield* validate(row.position === index && Model.terminal(row.state))
      const { result, failure } = row.details

      return yield* Match.value(row.state).pipe(
        Match.when(
          () => bytes > 65_536,
          () => Effect.undefined
        ),
        Match.when("Succeeded", () =>
          Option.match(Option.fromNullishOr(result), {
            onNone: () => Effect.fail(Queries.corrupt()),
            onSome: (text) =>
              decode(text).pipe(
                Effect.mapError(Queries.corrupt),
                Effect.map((value) =>
                  Boolean.match(family.failure === "collect", {
                    onTrue: () => outcome.Succeeded({ value }),
                    onFalse: () => value
                  })
                )
              )
          })
        ),
        Match.when("Failed", () =>
          Option.match(Option.fromNullishOr(result).pipe(Option.filter(() => failure === "Domain")), {
            onSome: (text) =>
              decode(text).pipe(
                Effect.mapError(Queries.corrupt),
                Effect.map((error) => outcome.Failed({ error }))
              ),
            onNone: () => Effect.succeed(outcome.Unavailable({ state: "Failed" }))
          })
        ),
        Match.whenOr("Cancelled", "Expired", "Defected", (state) =>
          Effect.succeed(outcome.Unavailable({ state }))
        ),
        Match.orElse(() => Effect.fail(Queries.corrupt()))
      )
    })
  )

  return yield* Effect.fromResult(canonicalText(results, 65_536, "payload-too-large")).pipe(Effect.option)
})

const progress = (family: Model.Family) => ({
  completed: family.completed,
  failed: family.failed,
  total: family.total
})

/** Finalize at most once while holding the parent row, in the last child's transaction. */
export const update = Effect.fnUntraced(function* (
  storage: Records.Storage,
  parent: Model.Row,
  family: Model.Family,
  now: number,
  state: Model.State = parent.state
) {
  const current = {
    ...parent,
    state,
    details: { ...parent.details, family, progress: progress(family) }
  }

  const count = family.completed + family.failed
  yield* validate(count <= family.total && !Model.terminal(parent.state))
  const finish = (row: Model.Row) => Records.save(storage, parent, row, now, "Joined")

  return yield* Match.value(family.stopping).pipe(
    Match.when(
      () => state === "Paused" || count !== family.total,
      () => Records.save(storage, parent, current, now, "Children")
    ),
    Match.whenOr("Expired", "Cancelled", (reason) => finish(Records.terminal(current, reason, now))),
    Match.when(
      () => family.failed > 0 && family.failure !== "collect",
      () => finish(Records.terminal(current, "Failed", now, "Children"))
    ),
    Match.orElse(() =>
      aggregate(storage.queries, parent, family).pipe(
        Effect.flatMap((result) =>
          finish(
            Option.match(result, {
              onSome: (value) => Records.terminal(current, "Succeeded", now, null, value),
              onNone: () => Records.terminal(current, "Failed", now, "InvalidData")
            })
          )
        )
      )
    )
  )
})

/** Only active siblings need acknowledgement; their leases remain fenced until then. */
export const stop = Effect.fnUntraced(function* (
  storage: Records.Storage,
  parent: Model.Row,
  family: Model.Family,
  reason: NonNullable<Model.Family["stopping"]>,
  now: number
) {
  const remaining = yield* storage.queries.find({
    parentId: parent.id,
    unfinished: true,
    lock: "update",
    limit: 1_000
  })

  const failed = yield* Effect.reduce(
    remaining,
    () => family.failed,
    (count, { row }) =>
      Match.value(row).pipe(
        Match.when({ state: "CancelRequested" }, () => Effect.succeed(count)),
        Match.when(
          (entry) => entry.leaseUntil === null,
          () =>
            Records.save(storage, row, Records.terminal(row, "Cancelled", now), now, "Cancelled").pipe(
              Effect.as(count + 1)
            )
        ),
        Match.orElse(() =>
          Records.save(storage, row, { ...row, state: "CancelRequested" }, now, "Cancelled").pipe(
            Effect.as(count)
          )
        )
      )
  )

  return yield* update(storage, parent, { ...family, failed, stopping: reason }, now, "CancelRequested")
})

export const account = Effect.fnUntraced(function* (
  storage: Records.Storage,
  parent: Model.Row | undefined,
  row: Model.Row,
  now: number
) {
  yield* Option.match(Option.fromNullishOr(parent).pipe(Option.filter(() => Model.terminal(row.state))), {
    onNone: () => Effect.void,
    onSome: (parent) =>
      Option.match(
        Option.fromNullishOr(parent.details.family).pipe(Option.filter(() => parent.id === row.parentId)),
        {
          onNone: () => Effect.fail(Queries.corrupt()),
          onSome: (family) => {
            const next = Boolean.match(row.state === "Succeeded", {
              onTrue: () => ({ ...family, completed: family.completed + 1 }),
              onFalse: () => ({ ...family, failed: family.failed + 1 })
            })

            return Match.value(family).pipe(
              Match.when(
                () => !family.stopping && parent.deadline !== null && parent.deadline <= now,
                () => stop(storage, parent, next, "Expired", now)
              ),
              Match.when(
                () => next.failed > 0 && family.failure === "fail-fast" && !family.stopping,
                () => stop(storage, parent, next, "Failed", now)
              ),
              Match.orElse(() => update(storage, parent, next, now))
            )
          }
        }
      )
  })
})

const waiting = (parent: Model.Row, family: Model.Family): Model.Row => ({
  ...parent,
  state: "WaitingForChildren",
  // The handler has finished. Holding its FIFO position could block its own children.
  fifoKey: null,
  leaseUntil: null,
  routed: true,
  details: { ...parent.details, family, progress: progress(family), worker: null }
})

export const register = Effect.fnUntraced(function* (
  storage: Records.Storage,
  parent: Model.Row,
  plan: Model.Plan,
  now: number
) {
  // Bounded single-level plans. Larger data belongs in referenced application storage.
  const invalid =
    parent.parentId !== null ||
    plan.inputs.length > 1_000 ||
    Array.reduce(
      plan.inputs,
      0,
      (size, input) => size + input.input.json.length + input.input.projection.length
    ) > 4_194_304

  return yield* Boolean.match(invalid, {
    onTrue: () =>
      Records.settle(storage, parent, Records.terminal(parent, "Failed", now, "InvalidData"), now, "Settled"),
    onFalse: () =>
      Effect.gen(function* () {
        const family: Model.Family = {
          total: plan.inputs.length,
          concurrency: plan.concurrency,
          failure: plan.failure,
          completed: 0,
          failed: 0,
          stopping: null
        }

        const next = waiting(parent, family)

        const saved = yield* Records.settle(
          storage,
          parent,
          Boolean.match(family.total === 0, {
            onTrue: () => Records.terminal(next, "Succeeded", now, null, "[]"),
            onFalse: () => next
          }),
          now,
          "Children"
        )

        yield* Effect.forEach(
          plan.inputs,
          (input, position) =>
            Records.insert(storage, { ...input, availableAt: now, deadline: parent.deadline }, now, {
              parent: { id: parent.id, position }
            }).pipe(Effect.catchTags({ Conflict: () => Effect.fail(Queries.writeError()) })),
          { discard: true }
        )

        yield* Effect.when(
          Effect.suspend(() => storage.client.wake(now)),
          Effect.succeed(family.total > 0)
        )

        return saved
      })
  })
})

export const retry = Effect.fnUntraced(function* (
  storage: Records.Storage,
  entry: Queries.Entry,
  selective: boolean,
  now: number
) {
  const row = entry.row
  const family = row.details.family

  yield* Effect.when(
    Effect.fail(new Conflict({ reason: "state" })),
    Effect.succeed(
      !Model.terminal(row.state) ||
        row.state === "Succeeded" ||
        (row.deadline !== null && row.deadline <= now) ||
        (selective && (!family || family.failed === 0 || !row.details.execution))
    )
  )

  const { row: successor } = yield* Records.insert(storage, Records.copy(entry, now), now, {
    previousId: row.id
  })

  return yield* Option.match(Option.fromNullishOr(family).pipe(Option.filter(() => selective)), {
    onNone: () => Effect.succeed(successor),
    onSome: (family) =>
      Effect.gen(function* () {
        const entries = yield* children(storage.queries, row.id)
        yield* validate(entries.length === family.total)

        yield* Effect.forEach(
          entries,
          Effect.fnUntraced(function* (previous, position) {
            yield* validate(previous.row.position === position && Model.terminal(previous.row.state))

            const { row: child } = yield* Records.insert(storage, Records.copy(previous, now), now, {
              previousId: previous.row.id,
              parent: { id: successor.id, position }
            })

            yield* Effect.when(
              Effect.gen(function* () {
                const result = yield* Effect.succeed(previous.row.details.result).pipe(
                  Effect.filterOrFail((value) => value !== null, Queries.corrupt)
                )

                // Reusing a completed result neither shortens its original protection
                // nor starts a new default window for a handler that did not run.
                const copied = Records.terminal(child, "Succeeded", now, null, result)

                yield* Records.save(
                  storage,
                  child,
                  { ...copied, cleanupAt: previous.row.cleanupAt },
                  now,
                  "Joined"
                )
              }),
              Effect.succeed(previous.row.state === "Succeeded")
            )
          }),
          { discard: true }
        )

        const next = waiting(
          { ...successor, details: { ...successor.details, execution: row.details.execution } },
          { ...family, failed: 0, stopping: null }
        )

        return yield* Records.save(storage, successor, next, now, "Children")
      })
  })
})
