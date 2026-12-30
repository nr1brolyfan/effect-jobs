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

  // A pause or reschedule during decoding changes the revision, but never the
  // input. Freeze a successful route on the locked row, preserving that change.
  if (row.routed || Model.terminal(row.state) || (!policy && row.revision !== ticket.row.revision)) {
    return
  }

  const now = yield* Queries.now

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

const claim = Effect.fnUntraced(function* (
  storage: Records.Storage,
  request: Store.ClaimRequest
): Effect.fn.Return<Model.Claim | undefined, Store.OperationError> {
  const q = storage.queries
  const { ticket, worker, lease } = request

  // Replacement locks the trigger before the affected families. Keep that
  // order even for an old ticket from a different version of the schedule.
  const triggerId =
    ticket.row.parentId === null
      ? ticket.row.triggerId
      : (yield* Records.byId(q, ticket.row.parentId))?.row.triggerId

  if (triggerId && (yield* q.trigger(triggerId))?.cancelAfter) {
    return undefined
  }

  const locked = yield* Family.lock(q, ticket.row.id, "skip")

  if (!locked || (locked.parent && locked.parent.state !== "WaitingForChildren")) {
    return undefined
  }

  const { entry } = locked
  const { row } = entry
  const execution = row.details.execution

  if (!execution || row.revision !== ticket.row.revision || !Model.ready(row.state)) {
    return undefined
  }

  const meters = yield* Limits.lock(q, row)

  // An earlier insertion may become visible or finish routing while a meter
  // is locked. Read both routed and unrouted predecessors in one snapshot.
  if (!(yield* q.canClaim(row.id, ticket.jobs))) {
    return undefined
  }

  const now = yield* Queries.now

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

  // Preserve the installation's routing scope for the locked recheck. Keep
  // only portable identities, since declarations can carry codec services.
  const tickets = (jobs: Queries.Jobs, search: Queries.Search) => {
    const scope = jobs.map(({ name, version }) => ({ name, version }))

    return Effect.map(q.find({ ...search, jobs }), (rows) => rows.map((row) => ({ ...row, jobs: scope })))
  }

  return {
    pendingRoutes: (jobs, limit, after = 0) =>
      client.standalone(tickets(jobs, { unrouted: true, limit, after })),
    route: (ticket, execution) => client.standalone(route(storage, ticket, execution)),
    candidates: (jobs, limit, cursor) =>
      client.standalone(
        Effect.flatMap(Queries.now, (due) => tickets(jobs, { limit, due, ...(cursor && { cursor }) }))
      ),
    claim: (request) => client.standalone(claim(storage, request)),
    nextWakeUp: (jobs, schedule) =>
      client.standalone(
        Effect.gen(function* () {
          const nextWakeUp = yield* q.wakeUp(jobs)
          const observedAt = yield* Queries.now

          if (schedule) {
            yield* schedule(nextWakeUp)
          }

          return { nextWakeUp, observedAt }
        })
      )
  }
}
