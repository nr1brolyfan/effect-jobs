import { Array, Effect, Match } from "effect"
import type * as Model from "../core/Model.js"
import type * as Policy from "../core/Policy.js"
import * as Telemetry from "../core/Telemetry.js"
import { maximum } from "../core/Time.js"
import * as Queries from "./Queries.js"

const initial = (rule: Policy.Rule, now: number): Queries.Meter => ({
  id: rule.id,
  algorithm: rule.algorithm,
  used: 0,
  last: now,
  staleAt: now
})

const ordered = (row: Model.Row) =>
  [...(row.details.execution?.rules ?? [])].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))

interface Decision {
  readonly accepted: boolean
  readonly next: number | null
  readonly meter: Queries.Meter
}

const inspect = (rule: Policy.Rule, meter: Queries.Meter, now: number): Decision =>
  Match.value(rule.algorithm).pipe(
    Match.when("concurrency", () => ({
      accepted: meter.used < rule.limit,
      next: null,
      meter: { ...meter, used: meter.used + 1, last: now, staleAt: null }
    })),
    Match.when("fixed-window", () => {
      const start = Math.floor(now / rule.per) * rule.per
      const used = meter.last < start ? 0 : meter.used
      const next = Math.min(maximum, start + rule.per)

      return {
        accepted: used < rule.limit,
        next,
        meter: { ...meter, used: used + 1, last: now, staleAt: next }
      }
    }),
    Match.when("token-bucket", () => {
      const used = Math.max(0, meter.used - ((now - meter.last) * rule.limit) / rule.per)
      const wait = Math.ceil(((used + 1 - rule.burst) * rule.per) / rule.limit)
      const staleAt = Math.min(maximum, now + Math.ceil(((used + 1) * rule.per) / rule.limit))

      return {
        accepted: used + 1 <= rule.burst,
        next: Math.min(maximum, now + Math.max(1, wait)),
        meter: { ...meter, used: used + 1, last: now, staleAt }
      }
    }),
    Match.exhaustive
  )

/** Lock the complete resource set in the same order before sampling the claim clock. */
export const lock = (q: Queries.Service, row: Model.Row) =>
  Effect.forEach(
    ordered(row),
    Effect.fnUntraced(function* (rule) {
      const meter = yield* q.meter(initial(rule, row.updatedAt))

      if (meter.algorithm !== rule.algorithm) {
        return yield* Queries.corrupt()
      }

      return { rule, meter }
    })
  )

export const acquire = Effect.fnUntraced(function* (
  q: Queries.Service,
  locked: ReadonlyArray<{ readonly rule: Policy.Rule; readonly meter: Queries.Meter }>,
  now: number
) {
  // A slower worker must not reopen a fixed window or refill the same interval twice.
  const behind = Array.some(locked, ({ meter }) => meter.algorithm !== "concurrency" && meter.last > now)
  yield* Telemetry.rateClockRegression.pipe(Effect.when(Effect.succeed(behind)))
  const decisions = Array.map(locked, ({ rule, meter }) => inspect(rule, meter, Math.max(now, meter.last)))
  const blocked = decisions.filter((decision) => !decision.accepted)

  if (blocked.length > 0) {
    // Measure allocation decisions, including contention before a rollback.
    yield* Effect.forEach(blocked, (decision) => Telemetry.denied(decision.meter.algorithm), {
      discard: true
    })

    return { accepted: false, next: Math.max(...blocked.map((decision) => decision.next ?? 0)) }
  }

  yield* Effect.forEach(decisions, (decision) => q.saveMeter(decision.meter), { discard: true })

  return { accepted: true, next: 0 }
})

export const release = Effect.fnUntraced(function* (q: Queries.Service, row: Model.Row, now: number) {
  for (const rule of ordered(row)) {
    if (rule.algorithm !== "concurrency") {
      continue
    }

    const meter = yield* q.meter(initial(rule, now))

    if (meter.algorithm !== "concurrency" || meter.used < 1) {
      return yield* Queries.corrupt()
    }

    yield* q.saveMeter({ ...meter, used: meter.used - 1, last: now, staleAt: meter.used === 1 ? now : null })
  }
})
