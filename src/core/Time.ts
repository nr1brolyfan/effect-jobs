import { DateTime, Duration, Effect, Option, Schema } from "effect"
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
const validInput = (input: Duration.Input | null) => {
  if (input === null) {
    return false
  }

  if (typeof input === "number") {
    return Number.isInteger(input)
  }

  if (typeof input !== "object" || Duration.isDuration(input)) {
    return true
  }

  if (isTuple(input)) {
    return Number.isFinite(input[0]) && Number.isFinite(input[1])
  }

  return components.every((key) => input[key] === undefined || Number.isFinite(input[key]))
}

export const millis = (input: Duration.Input, field: string, allowZero = false) => {
  if (!validInput(input)) {
    return Effect.fail(new Invalid({ field }))
  }

  const nanos = Duration.toNanos(input)

  if (Option.isNone(nanos) || nanos.value % 1_000_000n !== 0n) {
    return Effect.fail(new Invalid({ field }))
  }

  const value = Number(nanos.value / 1_000_000n)

  return value >= (allowZero ? 0 : 1) && value <= maximum
    ? Effect.succeed(value)
    : Effect.fail(new Invalid({ field }))
}

export const instant = (input: Instant, field: string) => {
  const value = DateTime.isDateTime(input) ? DateTime.toEpochMillis(input) : input

  return Schema.is(Timestamp)(value) ? Effect.succeed(value) : Effect.fail(new Invalid({ field }))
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
  if (when.at === undefined && when.delay === undefined) {
    return yield* instant(now, "delay")
  }

  if (!isSchedule(when)) {
    return yield* new Invalid({ field: "delay/at" })
  }

  if (when.at !== undefined) {
    return yield* instant(when.at, "at")
  }

  const delay = yield* millis(when.delay, "delay", true)

  return yield* instant(now + delay, "delay")
})
