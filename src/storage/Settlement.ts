import { Effect, Match, Number, Schema } from "effect"
import { Invalid, LeaseLost } from "../core/Errors.js"
import * as Model from "../core/Model.js"
import type * as Store from "../core/Store.js"
import { maximum } from "../core/Time.js"
import * as Family from "./Family.js"
import * as Limits from "./Limits.js"
import * as Queries from "./Queries.js"
import * as Records from "./Records.js"

const expired = (row: Model.Row, now: number) => row.deadline !== null && row.deadline <= now

const owned = Effect.fnUntraced(function* (
  q: Queries.Service,
  claim: Model.Claim,
  phase: Store.ClaimPhase | "settling" = "running"
) {
  const locked = yield* Match.value(phase).pipe(
    Match.when("settling", () => Family.lock(q, claim.id, "update")),
    Match.orElse(() =>
      Effect.map(Records.byId(q, claim.id, "update"), (entry) => ({ entry, parent: undefined }))
    )
  )

  const row = locked?.entry?.row
  const now = yield* Queries.now

  if (
    !row ||
    row.leaseUntil === null ||
    // A delayed heartbeat must not revive an overdue claim before invocation.
    // Once work starts, expiry only authorizes recovery under the same row lock.
    (phase === "preparing" && row.leaseUntil <= now) ||
    !Model.active(row.state) ||
    row.details.generation !== claim.generation ||
    row.details.worker !== claim.worker ||
    row.details.attempt !== claim.attempt ||
    Model.identity(row) !== Model.identity(claim)
  ) {
    return yield* new LeaseLost()
  }

  return { row, now, leaseUntil: row.leaseUntil, parent: locked.parent }
})

const renew = Effect.fnUntraced(function* (
  storage: Records.Storage,
  claim: Model.Claim,
  lease: number,
  phase: Store.ClaimPhase
) {
  const q = storage.queries
  const { row, now, leaseUntil: previous } = yield* owned(q, claim, phase)

  if (expired(row, now)) {
    return "Expired" as const
  }

  if (row.state === "Running") {
    const leaseUntil = Number.clamp(now + lease, { minimum: previous, maximum })

    if (!(yield* q.update(row, { ...row, leaseUntil }, true))) {
      return yield* new LeaseLost()
    }

    yield* storage.client.wake(Math.min(leaseUntil, row.deadline ?? maximum))
  }

  return row.state
})

const progress = Effect.fnUntraced(function* (
  storage: Records.Storage,
  claim: Model.Claim,
  progress: Model.Progress
) {
  const { row, now } = yield* owned(storage.queries, claim)

  if (expired(row, now)) {
    return yield* new LeaseLost()
  }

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

const settle = Effect.fnUntraced(function* (
  storage: Records.Storage,
  claim: Model.Claim,
  settlement: Model.Settlement
) {
  const q = storage.queries
  const { row, now, parent } = yield* owned(q, claim, "settling")
  const finish = (next: Model.Row) => Records.settle(storage, row, next, now, "Settled")

  const apply = Effect.fnUntraced(function* () {
    if (row.state === "CancelRequested") {
      return yield* finish(Records.terminal(row, "Cancelled", now))
    }

    if (expired(row, now)) {
      return yield* finish(Records.terminal(row, "Expired", now))
    }

    if (row.state === "PauseRequested" && settlement._tag === "Stopped") {
      return yield* finish(Records.pause(Records.ready(row, now, now)))
    }

    return yield* Match.value(settlement).pipe(
      Match.tag("Success", (result) => finish(Records.terminal(row, "Succeeded", now, null, result.result))),
      Match.tag("Failure", (result) =>
        finish(Records.terminal(row, "Failed", now, result.failure, result.result))
      ),
      Match.tag("Expired", () => finish(Records.terminal(row, "Expired", now))),
      Match.tag("Defect", () => finish(Records.terminal(row, "Defected", now))),
      Match.tag("Stopped", () => finish(Records.ready(row, now, now))),
      Match.tag("Retry", (retry) => {
        const availableAt = now + retry.delay

        if (availableAt > maximum) {
          return finish(Records.terminal(row, "Failed", now, "InvalidData"))
        }

        const next = Records.ready(
          {
            ...row,
            details: { ...row.details, retries: row.details.retries + 1 }
          },
          now,
          availableAt,
          true
        )

        const scheduled = row.state === "PauseRequested" ? Records.pause(next) : next

        return Records.settle(storage, row, scheduled, now, "Settled", retry.reason)
      }),
      Match.tag("Children", (plan) => Family.register(storage, row, plan.plan, now)),
      Match.exhaustive
    )
  })

  const saved = yield* apply()
  yield* Limits.release(q, row, now)
  yield* Family.account(storage, parent, saved, now)

  return Model.status(saved)
})

const recoverOne = Effect.fnUntraced(function* (storage: Records.Storage, id: string) {
  const q = storage.queries
  const locked = yield* Family.lock(q, id, "skip")

  if (!locked || Model.terminal(locked.entry.row.state)) {
    return false
  }

  const row = locked.entry.row
  const now = yield* Queries.now
  const ended = expired(row, now)
  const lease = row.leaseUntil

  if (!ended && (lease === null || lease > now)) {
    return false
  }

  if (row.details.family) {
    if (row.details.family.stopping !== null) {
      return false
    }

    yield* Family.stop(storage, row, row.details.family, "Expired", now)

    return true
  }

  const next = () => {
    if (row.state === "CancelRequested") {
      return Records.terminal(row, "Cancelled", now)
    }

    if (ended) {
      return Records.terminal(row, "Expired", now)
    }

    const recoveries = row.details.recoveries + 1
    const lost = { ...row, details: { ...row.details, recoveries } }

    if (recoveries > (row.details.execution?.settings.recoveryAttempts ?? 0)) {
      return Records.terminal(lost, "Failed", now, "Recovery")
    }

    const retry = Records.ready(lost, now, now)

    return row.state === "PauseRequested" ? Records.pause(retry) : retry
  }

  const saved = yield* Records.save(storage, row, next(), now, ended ? "Expired" : "Recovered")

  if (lease !== null) {
    yield* Limits.release(q, row, now)
  }

  yield* Family.account(storage, locked.parent, saved, now)

  return true
})

export const make = (
  storage: Records.Storage
): Pick<Store.Service, "renew" | "progress" | "check" | "settle" | "recover"> => {
  const { client, queries: q } = storage

  return {
    renew: (claim, lease, phase = "running") => client.standalone(renew(storage, claim, lease, phase)),
    progress: (claim, value) => client.standalone(progress(storage, claim, value)),
    check: (claim, phase) =>
      client.standalone(
        Effect.map(owned(q, claim, phase), (current) =>
          expired(current.row, current.now) ? "Expired" : current.row.state
        )
      ),
    settle: (claim, settlement) => client.standalone(settle(storage, claim, settlement)),
    recover: Effect.fnUntraced(function* (jobs, limit) {
      const entries = yield* client.standalone(
        Effect.flatMap(Queries.now, (recover) => q.find({ jobs, recover, limit }))
      )

      let recovered = 0

      for (const entry of entries) {
        if (yield* client.standalone(recoverOne(storage, entry.row.id))) {
          recovered++
        }
      }

      return recovered
    })
  }
}
