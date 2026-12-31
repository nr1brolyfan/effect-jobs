import * as Array from "effect/Array"
import * as Boolean from "effect/Boolean"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Model from "../core/Model.ts"
import type * as Policy from "../core/Policy.ts"
import type * as Store from "../core/Store.ts"
import { maximum } from "../core/Time.ts"
import * as Family from "./Family.ts"
import * as Limits from "./Limits.ts"
import * as Queries from "./Queries.ts"
import * as Records from "./Records.ts"

const withParent = (policy: Policy.Execution, parent: Model.Row | undefined) =>
  Option.match(Option.fromNullishOr(parent), {
    onNone: () => Effect.succeed(policy),
    onSome: (owner) =>
      Effect.succeed(owner.details.family).pipe(
        Effect.filterOrFail((family) => family !== null, Queries.corrupt),
        Effect.map((family): Policy.Execution => ({
          ...policy,
          rules: [
            ...policy.rules,
            {
              id: `parent:${owner.id}`,
              algorithm: "concurrency",
              limit: family.concurrency,
              per: 0,
              burst: family.concurrency
            }
          ]
        }))
      )
  })

/** Snapshot execution settings before allocation. Include future rows to enforce FIFO across delays. */
const routeRun = Effect.fnUntraced(function* (
  storage: Records.Storage,
  ticket: Store.Ticket,
  policy: Policy.Execution | null
) {
  const q = storage.queries
  const locked = yield* Family.lockTicket(q, ticket.row, "update")

  // A pause or reschedule during decoding changes the revision, but never the
  // input. Freeze a successful route on the locked row, preserving that change.
  yield* Option.fromNullishOr(locked).pipe(
    Option.filter(
      ({ entry: { row } }) =>
        !row.routed && !Model.terminal(row.state) && (policy !== null || row.revision === ticket.row.revision)
    ),
    Option.match({
      onNone: () => Effect.void,
      onSome: Effect.fnUntraced(function* ({ parent, entry: { row } }) {
        const now = yield* Queries.now

        yield* Option.match(Option.fromNullishOr(policy), {
          onNone: () => {
            const terminal = Boolean.match(row.deadline !== null && row.deadline <= now, {
              onTrue: () => Records.terminal(row, "Expired", now),
              onFalse: () => Records.terminal(row, "Failed", now, "InvalidData")
            })

            return Records.save(storage, row, terminal, now, "Settled").pipe(
              Effect.flatMap((saved) => Family.account(storage, parent, saved, now))
            )
          },
          onSome: Effect.fnUntraced(function* (settings) {
            const fifoKey = Boolean.match(settings.fifo, {
              onFalse: () => null,
              onTrue: () =>
                Array.findFirst(settings.rules, (rule) => rule.algorithm === "concurrency").pipe(
                  Option.match({ onSome: (rule) => rule.id, onNone: () => `job:${Model.identity(row)}` })
                )
            })

            const execution = yield* withParent(settings, parent)

            const next = {
              ...row,
              queue: execution.settings.queue,
              routed: true,
              fifoKey,
              details: { ...row.details, execution }
            }

            yield* q
              .update(row, next, false)
              .pipe(Effect.filterOrFail((updated) => updated, Queries.writeError))
          })
        })
      })
    })
  )
})

const allocate = Effect.fnUntraced(function* (
  storage: Records.Storage,
  request: Store.ClaimRequest,
  entry: Queries.Entry,
  execution: Policy.Execution,
  now: number
) {
  const { worker, lease } = request
  const { row } = entry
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
    parentId: row.parentId,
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

const claimReady = Effect.fnUntraced(function* (
  storage: Records.Storage,
  request: Store.ClaimRequest,
  entry: Queries.Entry,
  execution: Policy.Execution
) {
  const q = storage.queries
  const { row } = entry
  const meters = yield* Limits.lock(q, row)

  // Use the locked row, not the original ticket. For independent runs only
  // the queue can block admission after the meter locks have been acquired.
  const eligible = yield* Boolean.match(
    row.fifoKey === null && row.parentId === null && row.triggerId === null,
    {
      onTrue: () => Effect.map(q.isPaused(row.queue), Boolean.not),
      // Earlier insertions can become visible or finish routing while we wait.
      // Read both routed and unrouted predecessors in one snapshot.
      onFalse: () => q.canClaim(row.id, request.ticket.jobs)
    }
  )

  return yield* Boolean.match(eligible, {
    onFalse: () => Effect.undefined,
    onTrue: () =>
      Effect.gen(function* () {
        const now = yield* Queries.now
        const due = row.availableAt <= now && (row.deadline === null || row.deadline > now) && now < maximum
        const decision = yield* Limits.acquire(q, meters, now).pipe(Effect.when(Effect.succeed(due)))

        return yield* Option.match(decision, {
          onNone: () => Effect.undefined,
          onSome: ({ accepted, next }) =>
            Boolean.match(accepted, {
              onTrue: () => allocate(storage, request, entry, execution, now),
              onFalse: () =>
                Effect.gen(function* () {
                  yield* q
                    .update(row, { ...row, availableAt: next }, false)
                    .pipe(Effect.filterOrFail((updated) => updated, Queries.writeError))

                  yield* storage.client.wake(next)
                }).pipe(Effect.when(Effect.succeed(next > now)), Effect.as(undefined))
            })
        })
      })
  })
})

const claimRun = Effect.fnUntraced(function* (
  storage: Records.Storage,
  request: Store.ClaimRequest
): Effect.fn.Return<Model.Claim | undefined, Store.OperationError> {
  const q = storage.queries
  const { ticket } = request

  // Replacement locks the trigger before the affected families. Keep that
  // order even for an old ticket from a different version of the schedule.
  const triggerId = yield* Option.match(Option.fromNullishOr(ticket.row.parentId), {
    onNone: () => Effect.succeed(ticket.row.triggerId),
    onSome: (id) => Effect.map(Records.byId(q, id), (parent) => parent?.row.triggerId)
  })

  const trigger = yield* Option.match(
    Option.fromNullishOr(triggerId).pipe(Option.filter((id) => id.length > 0)),
    {
      onNone: () => Effect.undefined,
      onSome: (id) => q.trigger(id)
    }
  )

  const locked = yield* Family.lockTicket(q, ticket.row, "skip").pipe(
    Effect.when(Effect.succeed(!trigger?.cancelAfter))
  )

  return yield* locked.pipe(
    Option.flatMap(Option.fromNullishOr),
    Option.filter(({ parent }) => !parent || parent.state === "WaitingForChildren"),
    Option.flatMap(({ entry }) =>
      Option.fromNullishOr(entry.row.details.execution).pipe(
        Option.filter(() => entry.row.revision === ticket.row.revision && Model.ready(entry.row.state)),
        Option.map((execution) => claimReady(storage, request, entry, execution))
      )
    ),
    Option.getOrElse(() => Effect.undefined)
  )
})

export const make = (
  storage: Records.Storage
): Pick<Store.Service, "pendingRoutes" | "route" | "claim" | "candidates" | "nextWakeUp"> => {
  const { client, queries: q } = storage

  // Preserve the installation's routing scope for the locked recheck. Keep
  // only portable identities, since declarations can carry codec services.
  const tickets = (jobs: Queries.Jobs, search: Queries.Search) => {
    const scope = Array.map(jobs, ({ name, version }) => ({ name, version }))

    return Effect.map(q.find({ ...search, jobs }), (rows) =>
      Array.map(rows, (row) => ({ ...row, jobs: scope }))
    )
  }

  const pendingRoutes: Store.Service["pendingRoutes"] = (jobs, limit, after = 0) =>
    client.scan(tickets(jobs, { unrouted: true, limit, after }))

  const route: Store.Service["route"] = (ticket, execution) =>
    client.standalone(routeRun(storage, ticket, execution))

  const candidates: Store.Service["candidates"] = (jobs, limit, cursor) =>
    client.scan(
      Effect.flatMap(Queries.now, (due) => tickets(jobs, { limit, due, ...(cursor && { cursor }) }))
    )

  const claim: Store.Service["claim"] = (request) => client.standalone(claimRun(storage, request))

  const nextWakeUp: Store.Service["nextWakeUp"] = (jobs, schedule) =>
    client.standalone(
      Effect.gen(function* () {
        const nextWakeUp = yield* q.wakeUp(jobs)
        const observedAt = yield* Queries.now

        yield* Option.match(Option.fromNullishOr(schedule), {
          onNone: () => Effect.void,
          onSome: (notify) => notify(nextWakeUp)
        })

        return { nextWakeUp, observedAt }
      })
    )

  return {
    pendingRoutes,
    route,
    candidates,
    claim,
    nextWakeUp
  }
}
