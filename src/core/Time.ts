import * as Array from "effect/Array"
import * as Boolean from "effect/Boolean"
import * as DateTime from "effect/DateTime"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Match from "effect/Match"
import * as Num from "effect/Number"
import * as Option from "effect/Option"
import * as Predicate from "effect/Predicate"
import * as Schema from "effect/Schema"
import { Invalid } from "./Errors.js"

export const maximum = 253_402_300_799_999
export const Timestamp = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum }))
export type Instant = DateTime.Utc | number

const components = [
  "weeks",
  "days",
  "hours",
  "minutes",
  "seconds",
  "milliseconds",
  "microseconds",
  "nanoseconds"
] as const

const isTuple = (input: Duration.Input): input is readonly [number, number] => Array.isArray(input)

// Duration conversion can normalize NaN to zero or ignore it in an additive input.
const validInput = (input: Duration.Input) =>
  Match.value(input).pipe(
    Match.when(Predicate.isNumber, Number.isInteger),
    Match.when(Duration.isDuration, () => true),
    Match.when(isTuple, ([seconds, nanos]) => Number.isFinite(seconds) && Number.isFinite(nanos)),
    Match.orElse(
      (value) =>
        typeof value !== "object" ||
        (Predicate.isNotNull(value) &&
          Array.every(components, (key) => value[key] === undefined || Number.isFinite(value[key])))
    )
  )

export const millis = (input: Duration.Input, field: string, allowZero = false) => {
  const value = Option.some(input).pipe(
    Option.filter(validInput),
    Option.flatMap(Duration.toNanos),
    Option.filter((nanos) => nanos % 1_000_000n === 0n),
    Option.map((nanos) => Number(nanos / 1_000_000n)),
    Option.filter(
      Num.between({ minimum: Boolean.match(allowZero, { onTrue: () => 0, onFalse: () => 1 }), maximum })
    )
  )

  return Effect.fromOption(value, () => new Invalid({ field }))
}

export const instant = (input: Instant, field: string) => {
  const value = Match.value(input).pipe(
    Match.when(DateTime.isDateTime, DateTime.toEpochMillis),
    Match.orElse((n) => n)
  )

  return Effect.fromOption(Option.liftPredicate(Schema.is(Timestamp))(value), () => new Invalid({ field }))
}

export type Schedule =
  | { readonly at: Instant; readonly delay?: never }
  | {
      readonly delay: Duration.Input
      readonly at?: never
    }

// Untyped callers can supply either field, both or neither. Only submission allows neither.
interface ScheduleFields {
  readonly at?: Instant
  readonly delay?: Duration.Input
}

export const isSchedule = (when: ScheduleFields): when is Schedule =>
  (when.at !== undefined) !== (when.delay !== undefined)

export const scheduledAt = Effect.fnUntraced(function* (when: Partial<Schedule>, now: number) {
  const at = Option.fromUndefinedOr(when.at)
  const delay = Option.fromUndefinedOr(when.delay)

  yield* Effect.when(
    Effect.fail(new Invalid({ field: "delay/at" })),
    Effect.succeed(Option.isSome(at) && Option.isSome(delay))
  )

  return yield* Option.match(at, {
    onSome: (value) => instant(value, "at"),
    onNone: () =>
      Option.match(delay, {
        onNone: () => instant(now, "delay"),
        onSome: (value) => Effect.flatMap(millis(value, "delay", true), (ms) => instant(now + ms, "delay"))
      })
  })
})
