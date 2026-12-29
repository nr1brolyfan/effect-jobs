import { Data, Duration, Effect, Pipeable, Random, Schema } from "effect"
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
    ...(decide ? { decide } : {}),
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
      predicate: previous ? (error: E) => previous(error) && test(error) : test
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
    ...(policy.decide ? { transientAttempts: Math.min(options.attempts, defaults.options.attempts) } : {}),
    delay,
    maxDelay,
    factor: options.factor,
    jitter: options.jitter ?? false,
    custom: policy.decide !== undefined || policy.predicate !== undefined
  }).pipe(Effect.mapError(() => new Invalid({ field: "retry" })))
})

/** An explicit retry-after is a lower bound, even with jitter or a capped backoff. */
export const delayFor = Effect.fnUntraced(function* <E>(
  policy: Retry<E>,
  schedule: Schedule,
  context: Context<E>,
  retryAfter?: Duration.Input
) {
  if (context.attempt >= schedule.attempts || (policy.predicate && !policy.predicate(context.error))) {
    return null
  }

  const decision = policy.decide?.(context)

  if (decision?._tag === "Stop") {
    return null
  }

  let delay = 0

  if (decision?._tag === "After") {
    delay = yield* Time.millis(decision.delay, "retry.after", true)
  } else if (schedule.delay > 0) {
    const base = Math.floor(
      Math.min(schedule.delay * schedule.factor ** (context.attempt - 1), schedule.maxDelay)
    )

    if (schedule.jitter) {
      const lower = Math.ceil(0.8 * base)
      const upper = Math.min(schedule.maxDelay, Math.floor(1.2 * base))
      delay = yield* Random.nextIntBetween(lower, upper)
    } else {
      delay = base
    }
  }

  const minimum = retryAfter === undefined ? 0 : yield* Time.millis(retryAfter, "retryAfter", true)

  return Math.max(delay, minimum)
})
