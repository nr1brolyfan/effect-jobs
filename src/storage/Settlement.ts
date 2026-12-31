import * as Boolean from "effect/Boolean"
import * as Effect from "effect/Effect"
import * as Match from "effect/Match"
import * as Number from "effect/Number"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { Invalid, LeaseLost } from "../core/Errors.ts"
import * as Model from "../core/Model.ts"
import type * as Store from "../core/Store.ts"
import { maximum } from "../core/Time.ts"
import * as Family from "./Family.ts"
import * as Limits from "./Limits.ts"
import * as Queries from "./Queries.ts"
import * as Records from "./Records.ts"

const expired = (row: Model.Row, now: number) => row.deadline !== null && row.deadline <= now

const owned = Effect.fnUntraced(function* (
  q: Queries.Service,
  claim: Model.Claim,
  phase: Store.ClaimPhase | "settling" = "running"
) {
  const locked = yield* Match.value(phase).pipe(
    Match.when("settling", () => Family.lockTicket(q, claim, "update")),
    Match.orElse(() =>
      Effect.map(Records.byId(q, claim.id, "update"), (entry) => ({ entry, parent: undefined }))
    )
  )

  const now = yield* Queries.now
  const lost = () => new LeaseLost()

  const row = yield* Effect.succeed(locked?.entry?.row).pipe(
    Effect.filterOrFail((value) => value !== undefined, lost),
    Effect.filterOrFail(
      (value) =>
        Model.active(value.state) &&
        value.details.generation === claim.generation &&
        value.details.worker === claim.worker &&
        value.details.attempt === claim.attempt &&
        Model.identity(value) === Model.identity(claim),
      lost
    )
  )

  // A delayed heartbeat must not revive an overdue claim before invocation.
  // Once work starts, expiry only authorizes recovery under the same row lock.
  const leaseUntil = yield* Effect.succeed(row.leaseUntil).pipe(
    Effect.filterOrFail((lease) => lease !== null, lost),
    Effect.filterOrFail((lease) => phase !== "preparing" || lease > now, lost)
  )

  return { row, now, leaseUntil, parent: locked?.parent }
})

const currentState = (row: Model.Row, now: number): Model.State =>
  Boolean.match(expired(row, now), { onTrue: () => "Expired" as const, onFalse: () => row.state })

const renewLease = Effect.fnUntraced(function* (
  storage: Records.Storage,
  claim: Model.Claim,
  lease: number,
  phase: Store.ClaimPhase
) {
  const q = storage.queries
  const { row, now, leaseUntil: previous } = yield* owned(q, claim, phase)

  const state = currentState(row, now)

  yield* Effect.gen(function* () {
    const leaseUntil = Number.clamp(now + lease, { minimum: previous, maximum })

    yield* q.update(row, { ...row, leaseUntil }, true).pipe(
      Effect.filterOrFail(
        (updated) => updated,
        () => new LeaseLost()
      )
    )

    yield* storage.client.wake(Math.min(leaseUntil, row.deadline ?? maximum))
  }).pipe(Effect.when(Effect.succeed(state === "Running")))

  return state
})

const recordProgress = Effect.fnUntraced(function* (
  storage: Records.Storage,
  claim: Model.Claim,
  progress: Model.Progress
) {
  const { row, now } = yield* owned(storage.queries, claim)

  yield* Effect.fail(new LeaseLost()).pipe(Effect.when(Effect.succeed(expired(row, now))))

  const value = yield* Schema.decodeEffect(Model.Progress, { onExcessProperty: "error" })(progress).pipe(
    Effect.mapError(() => new Invalid({ field: "progress" }))
  )

  yield* Records.settle(
    storage,
    row,
    { ...row, details: { ...row.details, progress: value } },
    now,
    "Progress"
  )
})

const pauseRequested = (row: Model.Row, next: Model.Row) =>
  Boolean.match(row.state === "PauseRequested", { onTrue: () => Records.pause(next), onFalse: () => next })

const settleRun = Effect.fnUntraced(function* (
  storage: Records.Storage,
  claim: Model.Claim,
  settlement: Model.Settlement
) {
  const q = storage.queries
  const { row, now, parent } = yield* owned(q, claim, "settling")
  const finish = (next: Model.Row) => Records.settle(storage, row, next, now, "Settled")

  const apply = () =>
    Match.value(settlement).pipe(
      Match.tag("Success", (result) => finish(Records.terminal(row, "Succeeded", now, null, result.result))),
      Match.tag("Failure", (result) =>
        finish(Records.terminal(row, "Failed", now, result.failure, result.result))
      ),
      Match.tag("Expired", () => finish(Records.terminal(row, "Expired", now))),
      Match.tag("Defect", () => finish(Records.terminal(row, "Defected", now))),
      Match.tag("Stopped", () => finish(Records.ready(row, now, now))),
      Match.tag("Retry", (retry) => {
        const availableAt = now + retry.delay

        return Boolean.match(availableAt > maximum, {
          onTrue: () => finish(Records.terminal(row, "Failed", now, "InvalidData")),
          onFalse: () => {
            const next = Records.ready(
              {
                ...row,
                details: { ...row.details, retries: row.details.retries + 1 }
              },
              now,
              availableAt,
              true
            )

            const scheduled = pauseRequested(row, next)

            return Records.settle(storage, row, scheduled, now, "Settled", retry.reason)
          }
        })
      }),
      Match.tag("Children", (plan) => Family.register(storage, row, plan.plan, now)),
      Match.exhaustive
    )

  const saved = yield* Match.value({ state: row.state, ended: expired(row, now), tag: settlement._tag }).pipe(
    Match.when({ state: "CancelRequested" }, () => finish(Records.terminal(row, "Cancelled", now))),
    Match.when({ ended: true }, () => finish(Records.terminal(row, "Expired", now))),
    Match.when({ state: "PauseRequested", tag: "Stopped" }, () =>
      finish(Records.pause(Records.ready(row, now, now)))
    ),
    Match.orElse(apply)
  )

  yield* Limits.release(q, row, now)
  yield* Family.account(storage, parent, saved, now)

  return Model.status(saved)
})

const recoveredRow = (row: Model.Row, now: number, ended: boolean) =>
  Match.value({ state: row.state, ended }).pipe(
    Match.when({ state: "CancelRequested" }, () => Records.terminal(row, "Cancelled", now)),
    Match.when({ ended: true }, () => Records.terminal(row, "Expired", now)),
    Match.orElse(() => {
      const recoveries = row.details.recoveries + 1
      const lost = { ...row, details: { ...row.details, recoveries } }

      return Boolean.match(recoveries > (row.details.execution?.settings.recoveryAttempts ?? 0), {
        onTrue: () => Records.terminal(lost, "Failed", now, "Recovery"),
        onFalse: () => pauseRequested(row, Records.ready(lost, now, now))
      })
    })
  )

const recoverLocked = Effect.fnUntraced(function* (
  storage: Records.Storage,
  row: Model.Row,
  parent: Model.Row | undefined
) {
  const now = yield* Queries.now
  const ended = expired(row, now)
  const lease = row.leaseUntil
  const family = row.details.family
  const due = ended || (lease !== null && lease <= now)

  const recovered = yield* Effect.gen(function* () {
    yield* Option.match(Option.fromNullishOr(family), {
      onSome: (plan) => Family.stop(storage, row, plan, "Expired", now),
      onNone: () =>
        Effect.gen(function* () {
          const event = Boolean.match(ended, {
            onTrue: () => "Expired" as const,
            onFalse: () => "Recovered" as const
          })

          const saved = yield* Records.save(storage, row, recoveredRow(row, now, ended), now, event)
          yield* Limits.release(storage.queries, row, now).pipe(Effect.when(Effect.succeed(lease !== null)))
          yield* Family.account(storage, parent, saved, now)
        })
    })
  }).pipe(Effect.when(Effect.succeed(due && (!family || family.stopping === null))))

  return Option.isSome(recovered)
})

const recoverOne = Effect.fnUntraced(function* (storage: Records.Storage, id: string) {
  const locked = yield* Family.lock(storage.queries, id, "skip")

  return yield* Option.fromNullishOr(locked).pipe(
    Option.filter(({ entry }) => !Model.terminal(entry.row.state)),
    Option.match({
      onNone: () => Effect.succeed(false),
      onSome: ({ entry, parent }) => recoverLocked(storage, entry.row, parent)
    })
  )
})

export const make = (
  storage: Records.Storage
): Pick<Store.Service, "renew" | "progress" | "check" | "settle" | "recover"> => {
  const { client, queries: q } = storage

  const renew: Store.Service["renew"] = (claim, lease, phase = "running") =>
    client.standalone(renewLease(storage, claim, lease, phase))

  const progress: Store.Service["progress"] = (claim, value) =>
    client.standalone(recordProgress(storage, claim, value))

  const check: Store.Service["check"] = (claim, phase) =>
    client.standalone(Effect.map(owned(q, claim, phase), (current) => currentState(current.row, current.now)))

  const settle: Store.Service["settle"] = (claim, settlement) =>
    client.standalone(settleRun(storage, claim, settlement))

  const recover: Store.Service["recover"] = Effect.fnUntraced(function* (jobs, limit) {
    const entries = yield* client.scan(
      Effect.flatMap(Queries.now, (recover) => q.find({ jobs, recover, limit }))
    )

    return yield* Effect.reduce(
      entries,
      () => 0,
      (total, entry) =>
        Effect.map(client.standalone(recoverOne(storage, entry.row.id)), (recovered) =>
          Boolean.match(recovered, { onTrue: () => total + 1, onFalse: () => total })
        )
    )
  })

  return {
    renew,
    progress,
    check,
    settle,
    recover
  }
}
