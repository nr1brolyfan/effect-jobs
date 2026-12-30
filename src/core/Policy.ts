import { Duration, Effect, Schema } from "effect"
import { Invalid } from "./Errors.js"
import * as Retry from "./Retry.js"
import * as Time from "./Time.js"

export const Name = Schema.String.check(Schema.isPattern(/^[a-zA-Z][a-zA-Z0-9._/-]{0,127}$/))
export const Key = Schema.String.check(Schema.isBetweenLength(1, 256), Schema.isPattern(/^[^\0\p{Cs}]+$/u))
export const Limit = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100_000 }))

const rateAlgorithm = Schema.Literals(["fixed-window", "token-bucket"])

export interface RateLimit<I> {
  readonly limit: number
  readonly per: Duration.Input
  readonly key?: (input: I) => string
  readonly algorithm?: "fixed-window" | "token-bucket"
  readonly burst?: number
}

export interface Limits<I> {
  readonly concurrency?: number | { readonly limit: number; readonly key: (input: I) => string }
  readonly rateLimit?: RateLimit<I>
  readonly ordering?: "fifo"
}

export interface Policy<I> extends Limits<I> {
  readonly name: string
}

export const make = <I = unknown>(name: string, limits: Limits<I>): Policy<I> =>
  Object.freeze({ ...limits, name })

export interface Options<I, E> extends Limits<I> {
  readonly queue?: string
  readonly policy?: Policy<I>
  readonly retry?: Retry.Retry<E>
  readonly timeout?: Duration.Input
  readonly recoveryAttempts?: number
  readonly retention?: {
    readonly success?: Duration.Input | "forever"
    readonly failure?: Duration.Input | "forever"
  }
}

export type Rule = typeof Rule.Type
export const Rule = Schema.Struct({
  id: Schema.String,
  limit: Limit,
  algorithm: Schema.Literals(["concurrency", "fixed-window", "token-bucket"]),
  per: Time.Timestamp,
  burst: Limit
})

export type Settings = typeof Settings.Type
export const Settings = Schema.Struct({
  queue: Name,
  timeout: Time.Timestamp.check(Schema.isGreaterThan(0)),
  retryDomain: Schema.Boolean,
  retry: Retry.Schedule,
  recoveryAttempts: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 100 })),
  successRetention: Time.Timestamp.pipe(Schema.NullOr),
  failureRetention: Time.Timestamp.pipe(Schema.NullOr)
})

export type Execution = typeof Execution.Type
export const Execution = Schema.Struct({
  settings: Settings,
  rules: Schema.Array(Rule),
  fifo: Schema.Boolean
})

const retention = (input: Duration.Input | "forever") =>
  input === "forever" ? Effect.succeed(null) : Time.millis(input, "retention", true)

const keyOf = <I>(resolve: ((input: I) => string) | undefined, input: I) =>
  resolve ? `key:${Key.make(resolve(input))}` : "global"

const rules = Effect.fnUntraced(function* <I>(scope: string, options: Limits<I>) {
  const concurrent = options.concurrency
  const rate = options.rateLimit
  const resolve: Array<(input: I) => Rule> = []

  if (concurrent !== undefined) {
    const limit = typeof concurrent === "number" ? concurrent : concurrent.limit
    const key = typeof concurrent === "number" ? undefined : concurrent.key

    if (!Schema.is(Limit)(limit) || (typeof concurrent !== "number" && typeof key !== "function")) {
      return yield* new Invalid({ field: "concurrency" })
    }

    resolve.push((input) => ({
      id: `${scope}:c:${keyOf(key, input)}`,
      algorithm: "concurrency",
      limit,
      per: 0,
      burst: limit
    }))
  }

  if (rate !== undefined) {
    const { limit, key } = rate
    const algorithm = rate.algorithm ?? "fixed-window"
    const burst = rate.burst ?? limit
    const per = yield* Time.millis(rate.per, "rateLimit.per")

    if (
      !Schema.is(Limit)(limit) ||
      !Schema.is(Limit)(burst) ||
      !Schema.is(rateAlgorithm)(algorithm) ||
      (algorithm === "fixed-window" && rate.burst !== undefined)
    ) {
      return yield* new Invalid({ field: "rateLimit" })
    }

    resolve.push((input) => ({
      id: `${scope}:r:${keyOf(key, input)}`,
      algorithm,
      limit,
      per,
      burst
    }))
  }

  return resolve
})

export const resolve = Effect.fnUntraced(function* <I, E>(identity: string, options: Options<I, E>) {
  const retry = options.retry ?? Retry.defaults

  const settings = yield* Schema.decodeEffect(Settings)({
    queue: options.queue ?? "default",
    timeout: yield* Time.millis(options.timeout ?? "5 minutes", "timeout"),
    retryDomain: options.retry !== undefined,
    retry: yield* Retry.resolve(retry),
    recoveryAttempts: options.recoveryAttempts ?? 3,
    successRetention: yield* retention(options.retention?.success ?? "24 hours"),
    failureRetention: yield* retention(options.retention?.failure ?? "7 days")
  }).pipe(Effect.mapError(() => new Invalid({ field: "handler" })))

  const all = yield* rules(`job:${identity}`, options)

  if (options.policy) {
    if (!Schema.is(Name)(options.policy.name)) {
      return yield* new Invalid({ field: "policy.name" })
    }

    all.push(...(yield* rules(`policy:${options.policy.name}`, options.policy)))
  }

  const fifo = options.ordering === "fifo" || options.policy?.ordering === "fifo"

  return {
    settings,
    fifo,
    forInput: (input: I) =>
      Effect.try({
        try: (): Execution => ({ settings, fifo, rules: all.map((resolve) => resolve(input)) }),
        catch: () => new Invalid({ field: "policy.key" })
      })
  }
})
