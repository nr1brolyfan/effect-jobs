import * as Boolean from "effect/Boolean"
import * as Data from "effect/Data"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Pipeable from "effect/Pipeable"
import * as Random from "effect/Random"
import * as Schema from "effect/Schema"
import { Invalid } from "./Errors.js"
import * as Time from "./Time.js"

export interface Context<E> {
  readonly error: E
  readonly attempt: number
  readonly firstAttemptAt: number
  readonly lastAttemptAt: number
  readonly elapsed: number
}

export type Decision = Data.TaggedEnum<{
  Stop: {}
  After: { readonly delay: Duration.Input }
}>
export const Decision = Data.taggedEnum<Decision>()
export const stop = Decision.Stop()
export const after = (delay: Duration.Input) => Decision.After({ delay })

export interface Options {
  readonly attempts: number
  readonly delay: Duration.Input
  readonly maxDelay?: Duration.Input
  readonly jitter?: boolean
}

export interface Retry<E> extends Pipeable.Pipeable {
  readonly options: Options & { readonly factor: number }
  readonly predicate?: (error: E) => boolean
  readonly decide?: (context: Context<E>) => Decision
}

const create = <E>(options: Retry<E>["options"], decide?: (context: Context<E>) => Decision): Retry<E> =>
  Object.freeze({
    options: Object.freeze(options),
    ...Option.match(Option.fromNullishOr(decide), { onNone: () => ({}), onSome: (decide) => ({ decide }) }),
    ...Pipeable.Prototype
  })

export const none = create<unknown>({ attempts: 1, delay: 0, factor: 1 })
export const immediate = (options: Pick<Options, "attempts">) =>
  create<unknown>({ attempts: options.attempts, delay: 0, factor: 1 })
export const fixed = (options: Options) => create<unknown>({ ...options, factor: 1 })
export const exponential = (options: Options & { readonly factor?: number }) =>
  create<unknown>({ ...options, factor: options.factor ?? 2 })

export const defaults = exponential({ attempts: 3, delay: "1 second", maxDelay: "1 minute", jitter: true })

/** Custom decisions apply to domain errors. Transients use default backoff within the shared attempt budget. */
export const make = <E>(decide: (context: Context<E>) => Decision, options?: { readonly attempts: number }) =>
  create<E>({ ...defaults.options, attempts: options?.attempts ?? 100 }, decide)

const whileError =
  <E>(test: (error: E) => boolean) =>
  (retry: Retry<E>): Retry<E> => {
    const previous = retry.predicate

    return Object.freeze({
      ...retry,
      predicate: Option.match(Option.fromNullishOr(previous), {
        onNone: () => test,
        onSome: (check) => (error: E) => check(error) && test(error)
      })
    })
  }

export { whileError as while }

const Attempts = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))

export type Schedule = typeof Schedule.Type
export const Schedule = Schema.Struct({
  attempts: Attempts,
  transientAttempts: Attempts.pipe(Schema.optionalKey),
  delay: Time.Timestamp,
  factor: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(1)),
  maxDelay: Time.Timestamp.check(Schema.isGreaterThan(0)),
  jitter: Schema.Boolean,
  custom: Schema.Boolean
})

export const resolve = Effect.fnUntraced(function* <E>(policy: Retry<E>) {
  const options = policy.options
  const delay = yield* Time.millis(options.delay, "retry.delay", true)
  const maxDelay = yield* Time.millis(options.maxDelay ?? Time.maximum, "retry.maxDelay")

  return yield* Schema.decodeEffect(Schedule)({
    attempts: options.attempts,
    ...Option.match(Option.fromNullishOr(policy.decide), {
      onSome: () => ({ transientAttempts: Math.min(options.attempts, defaults.options.attempts) }),
      onNone: () => ({})
    }),
    delay,
    maxDelay,
    factor: options.factor,
    jitter: options.jitter ?? false,
    custom: policy.decide !== undefined || policy.predicate !== undefined
  }).pipe(Effect.mapError(() => new Invalid({ field: "retry" })))
})

const backoff = (schedule: Schedule, attempt: number) => {
  const base = Boolean.match(schedule.delay > 0, {
    onFalse: () => 0,
    onTrue: () => Math.floor(Math.min(schedule.delay * schedule.factor ** (attempt - 1), schedule.maxDelay))
  })

  return Boolean.match(schedule.jitter && schedule.delay > 0, {
    onFalse: () => Effect.succeed(base),
    onTrue: () =>
      Random.nextIntBetween(Math.ceil(0.8 * base), Math.min(schedule.maxDelay, Math.floor(1.2 * base)))
  })
}

/** An explicit retry-after is a lower bound, even with jitter or a capped backoff. */
export const delayFor = Effect.fnUntraced(function* <E>(
  policy: Retry<E>,
  schedule: Schedule,
  context: Context<E>,
  retryAfter?: Duration.Input
) {
  const exhausted =
    context.attempt >= schedule.attempts ||
    (policy.predicate !== undefined && !policy.predicate(context.error))

  const decision = Boolean.match(exhausted, { onTrue: () => stop, onFalse: () => policy.decide?.(context) })

  const delay = yield* Effect.gen(function* () {
    const value = yield* Option.match(
      Option.fromNullishOr(decision).pipe(Option.filter((d) => d._tag === "After")),
      {
        onSome: (after) => Time.millis(after.delay, "retry.after", true),
        onNone: () => backoff(schedule, context.attempt)
      }
    )

    const minimum = yield* Option.match(Option.fromUndefinedOr(retryAfter), {
      onNone: () => Effect.succeed(0),
      onSome: (input) => Time.millis(input, "retryAfter", true)
    })

    return Math.max(value, minimum)
  }).pipe(Effect.when(Effect.succeed(decision?._tag !== "Stop")))

  return Option.getOrNull(delay)
})
