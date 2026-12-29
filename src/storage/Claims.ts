import { Effect } from "effect"
import * as Model from "../core/Model.js"
import type * as Policy from "../core/Policy.js"
import type * as Store from "../core/Store.js"
import { maximum } from "../core/Time.js"
import * as Family from "./Family.js"
import * as Limits from "./Limits.js"
import * as Queries from "./Queries.js"
import * as Records from "./Records.js"

/** Snapshot execution settings before allocation. Include future rows to enforce FIFO across delays. */
const route = Effect.fnUntraced(function* (
  storage: Records.Storage,
  ticket: Store.Ticket,
  policy: Policy.Execution | null
) {
  const q = storage.queries
  const locked = yield* Family.lock(q, ticket.row.id, "update")

  if (!locked) {
    return
  }

  const { parent, entry } = locked
  const { row } = entry

  if (row.routed || Model.terminal(row.state) || row.revision !== ticket.row.revision) {
    return
  }

  const now = yield* q.now

  if (!policy) {
    const failed = yield* Records.save(
      storage,
      row,
      Records.terminal(row, "Failed", now, "InvalidData"),
      now,
      "Settled"
    )

    yield* Family.account(storage, parent, failed, now)

    return
  }

  const key = policy.rules.find((rule) => rule.algorithm === "concurrency")?.id
  const fifoKey = policy.fifo ? (key ?? `job:${Model.identity(row)}`) : null
  let execution = policy

  if (parent) {
    const family = parent.details.family

    if (!family) {
      return yield* Queries.corrupt()
    }

    execution = {
      ...policy,
      rules: [
        ...policy.rules,
        {
          id: `parent:${parent.id}`,
          algorithm: "concurrency",
          limit: family.concurrency,
          per: 0,
          burst: family.concurrency
        }
      ]
    }
  }

  const next = {
    ...row,
    queue: execution.settings.queue,
    routed: true,
    fifoKey,
    details: { ...row.details, execution }
  }

  if (!(yield* q.update(row, next, false))) {
    return yield* Queries.writeError()
  }
})

const ordered = Effect.fnUntraced(function* (q: Queries.Service, entry: Queries.Entry) {
  const { row, sequence } = entry
  const previous = { unfinished: true, before: sequence, limit: 1 }

  if (row.fifoKey !== null) {
    if (
      (yield* q.find({ ...previous, fifoKey: row.fifoKey })).length ||
      (yield* q.find({ ...previous, job: row, unrouted: true })).length
    ) {
      return false
    }
  }

  if (row.triggerId !== null && row.details.serialTrigger) {
    return (yield* q.find({ ...previous, triggerId: row.triggerId })).length === 0
  }

  return true
})

const claim = Effect.fnUntraced(function* (
  storage: Records.Storage,
  request: Store.ClaimRequest
): Effect.fn.Return<Model.Claim | undefined, Store.OperationError> {
  const q = storage.queries
  const { ticket, worker, lease } = request
  const locked = yield* Family.lock(q, ticket.row.id, "skip")

  if (!locked || (locked.parent && locked.parent.state !== "WaitingForChildren")) {
    return undefined
  }

  const { entry } = locked
  const { row } = entry
  const execution = row.details.execution

  if (
    !execution ||
    row.revision !== ticket.row.revision ||
    !Model.ready(row.state) ||
    (yield* q.isPaused(row.queue)) ||
    !(yield* ordered(q, entry))
  ) {
    return undefined
  }

  const meters = yield* Limits.lock(q, row)
  const now = yield* q.now

  if (row.availableAt > now || (row.deadline !== null && row.deadline <= now) || now >= maximum) {
    return undefined
  }

  const decision = yield* Limits.acquire(q, meters, now)

  if (!decision.accepted) {
    if (decision.next > now) {
      if (!(yield* q.update(row, { ...row, availableAt: decision.next }, false))) {
        return yield* Queries.writeError()
      }

      yield* storage.client.wake(decision.next)
    }

    return undefined
  }

  const generation = row.details.generation + 1
  const attempt = row.details.attempt + 1
  const firstAttemptAt = row.details.firstAttemptAt ?? now
  const leaseUntil = Math.min(now + lease, maximum)

  const next: Model.Row = {
    ...row,
    state: "Running",
    leaseUntil,
    details: { ...row.details, generation, attempt, firstAttemptAt, lastAttemptAt: now, worker }
  }

  yield* Records.save(storage, row, next, now, "Claimed")

  return {
    id: row.id,
    name: row.name,
    version: row.version,
    worker,
    attempt,
    retryAttempt: row.details.retries + 1,
    generation,
    firstAttemptAt,
    lastAttemptAt: now,
    deadline: row.deadline,
    execution,
    metadata: row.details.metadata,
    input: entry.input
  }
})

export const make = (
  storage: Records.Storage
): Pick<Store.Service, "pendingRoutes" | "route" | "claim" | "candidates" | "nextWakeUp"> => {
  const { client, queries: q } = storage

  return {
    pendingRoutes: (jobs, limit) => client.standalone(q.find({ jobs, unrouted: true, limit })),
    route: (ticket, execution) => client.standalone(route(storage, ticket, execution)),
    candidates: (jobs, limit, cursor) =>
      client.standalone(
        Effect.flatMap(q.now, (due) => q.find({ jobs, limit, due, ...(cursor ? { cursor } : {}) }))
      ),
    claim: (request) => client.standalone(claim(storage, request)),
    nextWakeUp: (jobs, schedule) =>
      client.standalone(
        Effect.gen(function* () {
          const nextWakeUp = yield* q.wakeUp(jobs)
          const observedAt = yield* q.now

          if (schedule) {
            yield* schedule(nextWakeUp)
          }

          return { nextWakeUp, observedAt }
        })
      )
  }
}
