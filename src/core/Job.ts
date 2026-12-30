import * as Array from "effect/Array"
import * as Boolean from "effect/Boolean"
import * as Cause from "effect/Cause"
import * as Clock from "effect/Clock"
import * as Context from "effect/Context"
import * as Data from "effect/Data"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Equal from "effect/Equal"
import * as Exit from "effect/Exit"
import * as Match from "effect/Match"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import type { Client } from "./Client.ts"
import * as Codec from "./Codec.ts"
import {
  type ExecutionError,
  Invalid,
  LeaseLost,
  StorageError,
  type SubmitError,
  TransactionRequired
} from "./Errors.ts"
import * as Handle from "./Handle.ts"
import * as Model from "./Model.ts"
import * as Policy from "./Policy.ts"
import * as Retry from "./Retry.ts"
import * as Telemetry from "./Telemetry.ts"

export type { Contract, SubmitOptions } from "./Codec.ts"

export class Current extends Context.Service<
  Current,
  {
    readonly id: string
    readonly attempt: number
    readonly metadata: Schema.JsonObject
    readonly checkCancellation: Effect.Effect<void, ExecutionError | Halted>
    readonly progress: (value: Model.Progress) => Effect.Effect<void, ExecutionError | Invalid>
  }
>()("effect-jobs/Job/Current") {}

/** Explicitly retryable infrastructure failure. The underlying provider response stays private. */
export class Transient extends Data.TaggedError("Transient")<{ readonly retryAfter?: Duration.Input }> {}
export class Halted extends Data.TaggedError("Halted")<{}> {}

export type Input<J extends Codec.Contract> = J["input"]["Type"]
export type Success<J extends Codec.Contract> = J["success"]["Type"]
export type Error<J extends Codec.Contract> = J["error"]["Type"]
export type Requirements<J extends Codec.Contract> =
  | J["input"]["DecodingServices"]
  | J["success"]["EncodingServices"]
  | J["error"]["EncodingServices"]

export { ChildResult } from "./Model.ts"

/** Element schema for `failure: "collect"`. Reuses both child codecs, including transformations. */
export const childResult = <J extends Codec.Contract>(job: J) => {
  const success: J["success"] = job.success
  const error: J["error"] = job.error

  return Schema.TaggedUnion({
    Succeeded: { value: success },
    Failed: { error },
    Unavailable: { state: Schema.Literals(["Failed", "Defected", "Cancelled", "Expired"]) }
  })
}

export class Children<A, R, Encoded> {
  declare readonly result: A
  declare readonly encoded: Encoded
  readonly prepare: (parent: Schema.Top) => Effect.Effect<Model.Plan, Invalid, R>

  constructor(prepare: (parent: Schema.Top) => Effect.Effect<Model.Plan, Invalid, R>) {
    // oxlint-disable-next-line effect-jobs/no-mutation -- Initialize the public readonly field; erasable TypeScript forbids constructor parameter properties.
    this.prepare = prepare
  }
}

interface ChildOptions<J extends Codec.Contract> {
  readonly inputs: ReadonlyArray<Input<J>>
  readonly concurrency?: number
  readonly failure?: Model.FailurePolicy
}

export function children<J extends Codec.Contract>(
  job: J,
  options: ChildOptions<NoInfer<J>> & { readonly failure: "collect" }
): Children<
  ReadonlyArray<Model.ChildResult<Success<J>, Error<J>>>,
  J["input"]["EncodingServices"],
  ReadonlyArray<Model.ChildResult<J["success"]["Encoded"], J["error"]["Encoded"]>>
>
export function children<J extends Codec.Contract>(
  job: J,
  options: ChildOptions<NoInfer<J>> & { readonly failure?: "wait-all" | "fail-fast" }
): Children<ReadonlyArray<Success<J>>, J["input"]["EncodingServices"], ReadonlyArray<J["success"]["Encoded"]>>

export function children<J extends Codec.Contract>(job: J, options: ChildOptions<J>) {
  return new Children(
    Effect.fnUntraced(function* (parent: Schema.Top) {
      const concurrency = options.concurrency ?? 10
      const failure = options.failure ?? "wait-all"

      yield* Effect.fail(new Invalid({ field: "children" })).pipe(
        Effect.when(
          Effect.succeed(
            !Schema.is(Policy.Limit)(concurrency) ||
              !Schema.is(Model.FailurePolicy)(failure) ||
              options.inputs.length > 1_000
          )
        )
      )

      // Join happens in storage, possibly on a different deployment. It assembles
      // encoded results and cannot run a custom parent transform or refinement.
      const element = Boolean.match(failure === "collect", {
        onTrue: () => childResult(job),
        onFalse: () => job.success
      })

      yield* Effect.fail(new Invalid({ field: "children.success" })).pipe(
        Effect.when(Effect.succeed(!Equal.equals(parent.ast, Schema.Array(element).ast)))
      )

      yield* Codec.validate(job)
      const inputs = yield* Effect.forEach(options.inputs, (input) => Codec.prepare(job, input, {}, 0))

      return { inputs, concurrency, failure }
    })
  )
}

export interface Prepared<R> {
  readonly execution: Policy.Execution
  readonly invoke: (claim: Model.Claim) => Effect.Effect<Model.Settlement, ExecutionError, R | Current>
}

export interface Compiled<R> {
  readonly job: Codec.Contract
  readonly settings: Policy.Settings
  readonly fifo: boolean
  readonly prepare: (
    input: Model.Artifact,
    saved: Model.Details["execution"]
  ) => Effect.Effect<Prepared<R>, Invalid | StorageError, R>
}

export interface Handler<J extends Codec.Contract, R> {
  readonly _tag: "Handler"
  readonly job: J
  readonly compile: Effect.Effect<Compiled<R>, Invalid>
}

export type HandlerError<E> = E | Transient | ExecutionError | Invalid | Halted

const invalidData = () => Model.failureWithoutResult("InvalidData")

const retryFailure = Effect.fnUntraced(function* <J extends Codec.Contract>(
  job: J,
  failure: HandlerError<Error<J>>,
  claim: Model.Claim,
  started: bigint,
  retry: Retry.Retry<Error<J>> | undefined
): Effect.fn.Return<Model.Settlement, ExecutionError | Invalid, J["error"]["EncodingServices"]> {
  const duration = Math.max(0, Number(((yield* Clock.monotonicTimeNanos) - started) / 1_000_000n))

  const context = {
    attempt: claim.retryAttempt,
    firstAttemptAt: claim.firstAttemptAt,
    lastAttemptAt: claim.lastAttemptAt,
    elapsed: Math.max(0, claim.lastAttemptAt - claim.firstAttemptAt) + duration
  }

  const schedule = claim.execution.settings.retry

  return yield* Match.value<unknown>(failure).pipe(
    Match.when(Match.instanceOf(Transient), (transient) =>
      Effect.gen(function* () {
        const delay = yield* Retry.delayFor(
          Retry.defaults,
          { ...schedule, attempts: schedule.transientAttempts ?? schedule.attempts },
          { ...context, error: transient },
          transient.retryAfter
        )

        return Option.match(Option.fromNullishOr(delay), {
          onNone: () => Model.failureWithoutResult("Attempts"),
          onSome: (delay) => Model.Settlement.Retry({ delay, reason: "Transient" })
        })
      })
    ),
    Match.orElse(() =>
      Effect.gen(function* () {
        const result = yield* Codec.result<J["error"]>(job.error, failure)

        const delay = yield* Effect.suspend(() => {
          const policy = Option.fromUndefinedOr(retry).pipe(
            Option.filter(() => schedule.custom),
            Option.getOrElse(() => Retry.defaults)
          )

          return Retry.delayFor<Error<J>>(policy, schedule, { ...context, error: failure })
        }).pipe(Effect.when(Effect.succeed(claim.execution.settings.retryDomain)))

        return Option.match(Option.flatMap(delay, Option.fromNullishOr), {
          onNone: () => Model.Settlement.Failure({ failure: "Domain", result }),
          onSome: (delay) => Model.Settlement.Retry({ delay, reason: "Domain" })
        })
      })
    )
  )
})

const failed = Effect.fnUntraced(function* <J extends Codec.Contract>(
  job: J,
  failure: HandlerError<Error<J>>,
  claim: Model.Claim,
  started: bigint,
  retry: Retry.Retry<Error<J>> | undefined
): Effect.fn.Return<Model.Settlement, ExecutionError | Invalid, J["error"]["EncodingServices"]> {
  return yield* Match.value<unknown>(failure).pipe(
    Match.when(Match.instanceOf(StorageError), (error) => Effect.fail(error)),
    Match.when(Match.instanceOf(LeaseLost), (error) => Effect.fail(error)),
    Match.when(Match.instanceOf(TransactionRequired), (error) => Effect.fail(error)),
    Match.when(Match.instanceOf(Invalid), () => Effect.succeed(invalidData())),
    Match.when(Match.instanceOf(Halted), () => Effect.succeed(Model.Settlement.Stopped())),
    Match.orElse(() => retryFailure(job, failure, claim, started, retry))
  )
})

type Implementation<J extends Codec.Contract, R, CR> = (
  input: Input<J>
) => Effect.Effect<Success<J> | Children<Success<J>, CR, J["success"]["Encoded"]>, HandlerError<Error<J>>, R>

const execute = Effect.fnUntraced(function* <J extends Codec.Contract, R, CR>(
  job: J,
  implementation: Implementation<J, R, CR>,
  input: Input<J>,
  claim: Model.Claim,
  retry: Retry.Retry<Error<J>> | undefined
): Effect.fn.Return<Model.Settlement, ExecutionError | Invalid, R | CR | Requirements<J>> {
  const started = yield* Clock.monotonicTimeNanos

  // Close handler resources with the application's Exit, before translating it to a settlement.
  const exit = yield* Effect.suspend(() => implementation(input)).pipe(
    Effect.scoped,
    Telemetry.invoke,
    Effect.exit
  )

  return yield* Exit.match(exit, {
    onFailure: (cause) =>
      Boolean.match(Cause.hasInterrupts(cause), {
        onTrue: () => Effect.interrupt,
        onFalse: () =>
          Array.head(cause.reasons).pipe(
            Option.filter(Cause.isFailReason),
            Option.filter(() => cause.reasons.length === 1),
            Option.match({
              onNone: () => Effect.succeed(Model.Settlement.Defect()),
              onSome: (reason) => failed(job, reason.error, claim, started, retry)
            })
          )
      }),
    onSuccess: (value) => {
      const isChildren = (
        output: typeof value
      ): output is Children<Success<J>, CR, J["success"]["Encoded"]> => output instanceof Children

      return Option.match(Option.liftPredicate(isChildren)(value), {
        onSome: (children) =>
          Effect.map(Telemetry.invoke(children.prepare(job.success)), (plan) =>
            Model.Settlement.Children({ plan })
          ),
        onNone: () =>
          Effect.map(Codec.result<J["success"]>(job.success, value), (result) =>
            Model.Settlement.Success({ result })
          )
      })
    }
  })
})

const handler = <J extends Codec.Contract, R, CR>(
  job: J,
  implementation: Implementation<J, R, CR>,
  options: Policy.Options<Input<J>, Error<J>>
): Handler<J, Exclude<R, Current> | CR | Requirements<J>> => {
  type Environment = Exclude<R, Current> | CR | Requirements<J>

  const compile = Effect.gen(function* () {
    yield* Codec.validate(job)
    const retry = options.retry

    const policy = yield* Policy.resolve(Model.identity(job), {
      ...options,
      queue: options.queue ?? job.queue
    })

    const prepare: Compiled<Environment>["prepare"] = Effect.fnUntraced(function* (artifact, saved) {
      const input = yield* Codec.read<J["input"]>(job.input, artifact)

      const execution = yield* Option.match(Option.fromNullishOr(saved), {
        onSome: Effect.succeed,
        onNone: () => policy.forInput(input)
      })

      const invoke = (claim: Model.Claim) =>
        execute(job, implementation, input, claim, retry).pipe(
          Effect.catchTags({
            Invalid: () => Effect.succeed(invalidData())
          })
        )

      return {
        execution,
        invoke
      }
    })

    return {
      job,
      settings: policy.settings,
      fifo: policy.fifo,
      prepare
    }
  })

  return Data.taggedEnum<Handler<J, Environment>>().Handler({ job, compile })
}

type Arguments<I> = [I] extends [void]
  ? [input?: I, options?: Codec.SubmitOptions]
  : [input: I, options?: Codec.SubmitOptions]

export interface Job<
  Name extends string,
  Version extends number,
  I extends Schema.Top,
  S extends Schema.Top,
  E extends Schema.Top
>
  extends Codec.Contract {
  readonly name: Name
  readonly version: Version
  readonly input: I
  readonly success: S
  readonly error: E
  readonly submit: (
    ...args: Arguments<I["Type"]>
  ) => Effect.Effect<Handle.Submitted<this>, SubmitError, Client | I["EncodingServices"]>
  readonly run: (id: string) => Handle.Of<this>
  readonly handle: <R, CR = never>(
    implementation: Implementation<this, R, CR>,
    options?: Policy.Options<I["Type"], E["Type"]>
  ) => Handler<this, Exclude<R, Current> | CR | Requirements<this>>
}

type Options = Partial<Omit<Codec.Contract, "name">>

// An optional declaration can omit a field even when its supplied type is a single literal or schema.
type WithDefault<Value, Fallback> = Value extends undefined ? Fallback : Value
type Field<O, K extends keyof Options, Fallback> = O extends Options
  ? K extends keyof O
    ? WithDefault<O[K], Fallback>
    : Fallback
  : Fallback

export function make<const N extends string>(name: N): Job<N, 1, Schema.Void, Schema.Void, Schema.Never>
export function make<const N extends string, const O extends Options | undefined>(
  name: N,
  options: O & (O extends Options ? Record<Exclude<keyof O, keyof Options>, never> : undefined)
): Job<
  N,
  Field<O, "version", 1>,
  Field<O, "input", Schema.Void>,
  Field<O, "success", Schema.Void>,
  Field<O, "error", Schema.Never>
>

export function make(name: string, options: Options = {}): Codec.Contract {
  return define(
    name,
    options.version ?? 1,
    options.queue ?? "default",
    options.input ?? Schema.Void,
    options.success ?? Schema.Void,
    options.error ?? Schema.Never
  )
}

function define<I extends Schema.Top, S extends Schema.Top, E extends Schema.Top>(
  name: string,
  version: number,
  queue: string,
  input: I,
  success: S,
  error: E
) {
  const submit: Job<string, number, I, S, E>["submit"] = (...args) =>
    Handle.submit(contract, args[0], args[1])

  const run: Job<string, number, I, S, E>["run"] = (id: string) => Handle.make(contract, id)

  const handle: Job<string, number, I, S, E>["handle"] = (implementation, policy = {}) =>
    handler(contract, implementation, policy)

  const contract: Job<string, number, I, S, E> = {
    name,
    version,
    queue,
    input,
    success,
    error,
    submit,
    run,
    handle
  }

  return Object.freeze(contract)
}
