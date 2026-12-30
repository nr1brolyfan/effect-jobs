import * as Array from "effect/Array"
import * as Boolean from "effect/Boolean"
import * as Effect from "effect/Effect"
import * as Match from "effect/Match"
import * as Order from "effect/Order"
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
  Array.sort(
    row.details.execution?.rules ?? [],
    Order.mapInput(Order.String, (rule: Policy.Rule) => rule.id)
  )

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
      const used = Boolean.match(meter.last < start, { onTrue: () => 0, onFalse: () => meter.used })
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
      const meter = yield* q
        .meter(initial(rule, row.updatedAt))
        .pipe(Effect.filterOrFail((value) => value.algorithm === rule.algorithm, Queries.corrupt))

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
  const blocked = Array.filter(decisions, (decision) => !decision.accepted)

  return yield* Boolean.match(blocked.length > 0, {
    // Measure allocation decisions, including contention before a rollback.
    onTrue: () =>
      Effect.forEach(blocked, (decision) => Telemetry.denied(decision.meter.algorithm), {
        discard: true
      }).pipe(
        Effect.as({
          accepted: false,
          next: Array.reduce(blocked, 0, (next, decision) => Math.max(next, decision.next ?? 0))
        })
      ),
    onFalse: () =>
      Effect.forEach(decisions, (decision) => q.saveMeter(decision.meter), { discard: true }).pipe(
        Effect.as({ accepted: true, next: 0 })
      )
  })
})

export const release = (q: Queries.Service, row: Model.Row, now: number) =>
  Effect.forEach(
    Array.filter(ordered(row), (rule) => rule.algorithm === "concurrency"),
    Effect.fnUntraced(function* (rule) {
      const meter = yield* q
        .meter(initial(rule, now))
        .pipe(
          Effect.filterOrFail(
            (value) => value.algorithm === "concurrency" && value.used >= 1,
            Queries.corrupt
          )
        )

      const staleAt = Boolean.match(meter.used === 1, { onTrue: () => now, onFalse: () => null })
      yield* q.saveMeter({ ...meter, used: meter.used - 1, last: now, staleAt })
    }),
    { discard: true }
  )
