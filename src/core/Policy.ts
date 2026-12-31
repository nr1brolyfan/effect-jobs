import * as Array from "effect/Array"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Match from "effect/Match"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { Invalid } from "./Errors.ts"
import * as Retry from "./Retry.ts"
import * as Time from "./Time.ts"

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
  Match.value(input).pipe(
    Match.when("forever", () => Effect.succeedNone),
    Match.orElse((duration) => Effect.asSome(Time.millis(duration, "retention", true)))
  )

const keyOf = <I>(resolve: ((input: I) => string) | undefined, input: I) =>
  Option.match(Option.fromNullishOr(resolve), {
    onNone: () => "global",
    onSome: (key) => `key:${Key.make(key(input))}`
  })

const rules = Effect.fnUntraced(function* <I>(scope: string, options: Limits<I>) {
  const concurrent = Option.fromUndefinedOr(options.concurrency)
  const rateLimit = Option.fromUndefinedOr(options.rateLimit)

  const concurrency = yield* concurrent.pipe(
    Option.map(
      Effect.fnUntraced(function* (value: NonNullable<Limits<I>["concurrency"]>) {
        const { limit, key } = Match.value(value).pipe(
          Match.when(Match.number, (limit) => ({ limit, key: undefined })),
          Match.orElse((config) => config)
        )

        yield* Effect.when(
          Effect.fail(new Invalid({ field: "concurrency" })),
          Effect.succeed(!Schema.is(Limit)(limit) || (typeof value !== "number" && typeof key !== "function"))
        )

        return (input: I): Rule => ({
          id: `${scope}:c:${keyOf(key, input)}`,
          algorithm: "concurrency",
          limit,
          per: 0,
          burst: limit
        })
      })
    ),
    Effect.transposeOption
  )

  const rateRule = yield* rateLimit.pipe(
    Option.map(
      Effect.fnUntraced(function* (rate: RateLimit<I>) {
        const { limit, key } = rate
        const algorithm = rate.algorithm ?? "fixed-window"
        const burst = rate.burst ?? limit
        const per = yield* Time.millis(rate.per, "rateLimit.per")

        yield* Effect.when(
          Effect.fail(new Invalid({ field: "rateLimit" })),
          Effect.succeed(
            !Schema.is(Limit)(limit) ||
              !Schema.is(Limit)(burst) ||
              !Schema.is(rateAlgorithm)(algorithm) ||
              (algorithm === "fixed-window" && rate.burst !== undefined)
          )
        )

        return (input: I): Rule => ({ id: `${scope}:r:${keyOf(key, input)}`, algorithm, limit, per, burst })
      })
    ),
    Effect.transposeOption
  )

  return Array.getSomes([concurrency, rateRule])
})

export const resolve = Effect.fnUntraced(function* <I, E>(identity: string, options: Options<I, E>) {
  const retry = options.retry ?? Retry.defaults

  const settings = yield* Schema.decodeEffect(Settings)({
    queue: options.queue ?? "default",
    timeout: yield* Time.millis(options.timeout ?? "5 minutes", "timeout"),
    retryDomain: options.retry !== undefined,
    retry: yield* Retry.resolve(retry),
    recoveryAttempts: options.recoveryAttempts ?? 3,
    successRetention: Option.getOrNull(yield* retention(options.retention?.success ?? "24 hours")),
    failureRetention: Option.getOrNull(yield* retention(options.retention?.failure ?? "7 days"))
  }).pipe(Effect.mapError(() => new Invalid({ field: "handler" })))

  const local = yield* rules(`job:${identity}`, options)

  const shared = yield* Option.match(Option.fromNullishOr(options.policy), {
    onNone: () => Effect.succeed([]),
    onSome: Effect.fnUntraced(function* (policy: Policy<I>) {
      yield* Effect.when(
        Effect.fail(new Invalid({ field: "policy.name" })),
        Effect.succeed(!Schema.is(Name)(policy.name))
      )

      return yield* rules(`policy:${policy.name}`, policy)
    })
  })

  const all = [...local, ...shared]

  const fifo = options.ordering === "fifo" || options.policy?.ordering === "fifo"

  const forInput = (input: I) =>
    Effect.try({
      try: (): Execution => ({ settings, fifo, rules: Array.map(all, (resolve) => resolve(input)) }),
      catch: () => new Invalid({ field: "policy.key" })
    })

  return {
    settings,
    fifo,
    forInput
  }
})
