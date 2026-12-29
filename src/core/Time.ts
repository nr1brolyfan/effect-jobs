import { DateTime, Duration, Effect, Option, Schema } from "effect"
import { Invalid } from "./Errors.js"

export const maximum = 253_402_300_799_999
export const Timestamp = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum }))
export type Instant = DateTime.Utc | number

export const millis = (input: Duration.Input, field: string, allowZero = false) => {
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

export const scheduledAt = Effect.fnUntraced(function* (when: Partial<Schedule>, now: number) {
  if (when.at !== undefined && when.delay !== undefined) {
    return yield* new Invalid({ field: "delay/at" })
  }

  if (when.at !== undefined) {
    return yield* instant(when.at, "at")
  }

  const delay = when.delay === undefined ? 0 : yield* millis(when.delay, "delay", true)

  return yield* instant(now + delay, "delay")
})
