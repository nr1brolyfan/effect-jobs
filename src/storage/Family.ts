import { Effect, Schema } from "effect"
import { Conflict } from "../core/Errors.js"
import { ChildResult } from "../core/Job.js"
import * as Model from "../core/Model.js"
import { canonicalText } from "../internal/codec/CanonicalJson.js"
import * as Queries from "./Queries.js"
import * as Records from "./Records.js"

const children = (q: Queries.Service, id: string) => q.find({ parentId: id, limit: 1_001 })

/** When both rows are needed every writer locks the parent first, including recovery and cancellation. */
export const lock = Effect.fnUntraced(function* (q: Queries.Service, id: string, mode: Queries.Lock) {
  const found = yield* Records.byId(q, id)

  if (!found) {
    return undefined
  }

  const parentId = found.row.parentId
  const parent = parentId === null ? undefined : yield* Records.byId(q, parentId, mode)

  if (parentId !== null && !parent) {
    return undefined
  }

  const entry = yield* Records.byId(q, id, mode)

  return entry && entry.row.parentId === parentId ? { entry, parent: parent?.row } : undefined
})

const decode = Schema.decodeEffect(Schema.fromJsonString(Schema.Json))
const outcome = ChildResult<Schema.Json, Schema.Json>()

const aggregate = Effect.fnUntraced(function* (q: Queries.Service, parent: Model.Row, family: Model.Family) {
  const entries = yield* children(q, parent.id)

  if (entries.length !== family.total) {
    return yield* Queries.corrupt()
  }

  let bytes = 0

  const results = yield* Effect.forEach(
    entries,
    Effect.fnUntraced(function* (entry, index) {
      const row = entry.row
      const { result, failure } = row.details

      if (row.position !== index || !Model.terminal(row.state)) {
        return yield* Queries.corrupt()
      }

      bytes += result?.length ?? 0

      if (bytes > 65_536) {
        return undefined
      }

      if (row.state === "Succeeded" && result !== null) {
        const value = yield* decode(result).pipe(Effect.mapError(Queries.corrupt))

        return family.failure === "collect" ? outcome.Succeeded({ value }) : value
      }

      if (row.state === "Failed" && failure === "Domain" && result !== null) {
        const error = yield* decode(result).pipe(Effect.mapError(Queries.corrupt))

        return outcome.Failed({ error })
      }

      if (
        row.state === "Failed" ||
        row.state === "Cancelled" ||
        row.state === "Expired" ||
        row.state === "Defected"
      ) {
        return outcome.Unavailable({ state: row.state })
      }

      return yield* Queries.corrupt()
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

  if (family.completed + family.failed > family.total || Model.terminal(parent.state)) {
    return yield* Queries.corrupt()
  }

  if (state === "Paused" || family.completed + family.failed !== family.total) {
    return yield* Records.save(storage, parent, current, now, "Children")
  }

  const finish = (row: Model.Row) => Records.save(storage, parent, row, now, "Joined")

  if (family.stopping === "Expired" || family.stopping === "Cancelled") {
    return yield* finish(Records.terminal(current, family.stopping, now))
  }

  if (family.failed > 0 && family.failure !== "collect") {
    return yield* finish(Records.terminal(current, "Failed", now, "Children"))
  }

  const result = yield* aggregate(storage.queries, parent, family)

  return yield* finish(
    result._tag === "Some"
      ? Records.terminal(current, "Succeeded", now, null, result.value)
      : Records.terminal(current, "Failed", now, "InvalidData")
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
  let failed = family.failed

  const remaining = yield* storage.queries.find({
    parentId: parent.id,
    unfinished: true,
    lock: "update",
    limit: 1_000
  })

  for (const entry of remaining) {
    const row = entry.row

    if (row.state === "CancelRequested") {
      continue
    }

    if (row.leaseUntil !== null) {
      yield* Records.save(storage, row, { ...row, state: "CancelRequested" }, now, "Cancelled")
    } else {
      yield* Records.save(storage, row, Records.terminal(row, "Cancelled", now), now, "Cancelled")
      failed++
    }
  }

  return yield* update(storage, parent, { ...family, failed, stopping: reason }, now, "CancelRequested")
})

export const account = Effect.fnUntraced(function* (
  storage: Records.Storage,
  parent: Model.Row | undefined,
  row: Model.Row,
  now: number
) {
  if (!parent || !Model.terminal(row.state)) {
    return
  }

  const family = parent.details.family

  if (!family || parent.id !== row.parentId) {
    return yield* Queries.corrupt()
  }

  const next =
    row.state === "Succeeded"
      ? { ...family, completed: family.completed + 1 }
      : { ...family, failed: family.failed + 1 }

  if (!family.stopping && parent.deadline !== null && parent.deadline <= now) {
    yield* stop(storage, parent, next, "Expired", now)
  } else if (next.failed > 0 && family.failure === "fail-fast" && !family.stopping) {
    yield* stop(storage, parent, next, "Failed", now)
  } else {
    yield* update(storage, parent, next, now)
  }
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
  if (
    parent.parentId !== null ||
    plan.inputs.length > 1_000 ||
    plan.inputs.reduce((size, input) => size + input.input.json.length + input.input.projection.length, 0) >
      4_194_304
  ) {
    return yield* Records.settle(
      storage,
      parent,
      Records.terminal(parent, "Failed", now, "InvalidData"),
      now,
      "Settled"
    )
  }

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
    family.total === 0 ? Records.terminal(next, "Succeeded", now, null, "[]") : next,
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

  if (family.total > 0) {
    yield* storage.client.wake(now)
  }

  return saved
})

export const retry = Effect.fnUntraced(function* (
  storage: Records.Storage,
  entry: Queries.Entry,
  selective: boolean,
  now: number
) {
  const row = entry.row
  const family = row.details.family

  if (
    !Model.terminal(row.state) ||
    row.state === "Succeeded" ||
    (row.deadline !== null && row.deadline <= now) ||
    (selective && (!family || family.failed === 0 || !row.details.execution))
  ) {
    return yield* new Conflict({ reason: "state" })
  }

  const successor = yield* Records.insert(storage, Records.copy(entry, now), now, { previousId: row.id })

  if (!selective || !family) {
    return successor
  }

  const entries = yield* children(storage.queries, row.id)

  if (entries.length !== family.total) {
    return yield* Queries.corrupt()
  }

  for (const [position, previous] of entries.entries()) {
    if (previous.row.position !== position || !Model.terminal(previous.row.state)) {
      return yield* Queries.corrupt()
    }

    const child = yield* Records.insert(storage, Records.copy(previous, now), now, {
      previousId: previous.row.id,
      parent: { id: successor.id, position }
    })

    if (previous.row.state === "Succeeded") {
      const result = previous.row.details.result

      if (result === null) {
        return yield* Queries.corrupt()
      }

      // Reusing a completed result neither shortens its original protection
      // nor starts a new default window for a handler that did not run.
      const copied = Records.terminal(child, "Succeeded", now, null, result)
      yield* Records.save(storage, child, { ...copied, cleanupAt: previous.row.cleanupAt }, now, "Joined")
    }
  }

  const next = waiting(
    { ...successor, details: { ...successor.details, execution: row.details.execution } },
    { ...family, failed: 0, stopping: null }
  )

  return yield* Records.save(storage, successor, next, now, "Children")
})
