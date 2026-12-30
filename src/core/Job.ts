import { Cause, Clock, Context, Data, Duration, Effect, Equal, Exit, Schema } from "effect"
import type { Client } from "./Client.js"
import * as Codec from "./Codec.js"
import {
  type ExecutionError,
  Invalid,
  LeaseLost,
  StorageError,
  type SubmitError,
  TransactionRequired
} from "./Errors.js"
import * as Handle from "./Handle.js"
import * as Model from "./Model.js"
import * as Policy from "./Policy.js"
import * as Retry from "./Retry.js"
import * as Telemetry from "./Telemetry.js"

export type { Contract, SubmitOptions } from "./Codec.js"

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

export { ChildResult } from "./Model.js"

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

      if (
        !Schema.is(Policy.Limit)(concurrency) ||
        !Schema.is(Model.FailurePolicy)(failure) ||
        options.inputs.length > 1_000
      ) {
        return yield* new Invalid({ field: "children" })
      }

      // Join happens in storage, possibly on a different deployment. It assembles
      // encoded results and cannot run a custom parent transform or refinement.
      const element = failure === "collect" ? childResult(job) : job.success

      if (!Equal.equals(parent.ast, Schema.Array(element).ast)) {
        return yield* new Invalid({ field: "children.success" })
      }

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
    saved: Policy.Execution | null
  ) => Effect.Effect<Prepared<R>, Invalid | StorageError, R>
}

export interface Handler<J extends Codec.Contract, R> {
  readonly _tag: "Handler"
  readonly job: J
  readonly compile: Effect.Effect<Compiled<R>, Invalid>
}

export type HandlerError<E> = E | Transient | ExecutionError | Invalid | Halted

const failed = Effect.fnUntraced(function* <J extends Codec.Contract>(
  job: J,
  failure: HandlerError<Error<J>>,
  claim: Model.Claim,
  started: bigint,
  retry: Retry.Retry<Error<J>> | undefined
): Effect.fn.Return<Model.Settlement, ExecutionError | Invalid, J["error"]["EncodingServices"]> {
  if (
    failure instanceof StorageError ||
    failure instanceof LeaseLost ||
    failure instanceof TransactionRequired
  ) {
    return yield* failure
  }

  if (failure instanceof Invalid) {
    return Model.Settlement.Failure({ failure: "InvalidData", result: null })
  }

  if (failure instanceof Halted) {
    return Model.Settlement.Stopped()
  }

  const duration = Math.max(0, Number(((yield* Clock.monotonicTimeNanos) - started) / 1_000_000n))

  const context = {
    attempt: claim.retryAttempt,
    firstAttemptAt: claim.firstAttemptAt,
    lastAttemptAt: claim.lastAttemptAt,
    elapsed: Math.max(0, claim.lastAttemptAt - claim.firstAttemptAt) + duration
  }

  const schedule = claim.execution.settings.retry

  if (failure instanceof Transient) {
    const delay = yield* Retry.delayFor(
      Retry.defaults,
      { ...schedule, attempts: schedule.transientAttempts ?? schedule.attempts },
      { ...context, error: failure },
      failure.retryAfter
    )

    return delay === null
      ? Model.Settlement.Failure({ failure: "Attempts", result: null })
      : Model.Settlement.Retry({ delay, reason: "Transient" })
  }

  const result = yield* Codec.result<J["error"]>(job.error, failure)

  const delay = claim.execution.settings.retryDomain
    ? yield* Retry.delayFor(schedule.custom && retry ? retry : Retry.defaults, schedule, {
        ...context,
        error: failure
      })
    : null

  return delay === null
    ? Model.Settlement.Failure({ failure: "Domain", result })
    : Model.Settlement.Retry({ delay, reason: "Domain" })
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

  if (Exit.isFailure(exit)) {
    if (Cause.hasInterrupts(exit.cause)) {
      return yield* Effect.interrupt
    }

    const reason = exit.cause.reasons[0]

    if (!reason || !Cause.isFailReason(reason) || exit.cause.reasons.length !== 1) {
      return Model.Settlement.Defect()
    }

    return yield* failed(job, reason.error, claim, started, retry)
  }

  if (exit.value instanceof Children) {
    return Model.Settlement.Children({ plan: yield* Telemetry.invoke(exit.value.prepare(job.success)) })
  }

  const result = yield* Codec.result<J["success"]>(job.success, exit.value)

  return Model.Settlement.Success({ result })
})

const handler = <J extends Codec.Contract, R, CR>(
  job: J,
  implementation: Implementation<J, R, CR>,
  options: Policy.Options<Input<J>, Error<J>>
): Handler<J, Exclude<R, Current> | CR | Requirements<J>> => ({
  _tag: "Handler",
  job,
  compile: Effect.gen(function* () {
    yield* Codec.validate(job)
    const retry = options.retry

    const policy = yield* Policy.resolve(Model.identity(job), {
      ...options,
      queue: options.queue ?? job.queue
    })

    return {
      job,
      settings: policy.settings,
      fifo: policy.fifo,
      prepare: Effect.fnUntraced(function* (artifact, saved) {
        const input = yield* Codec.read<J["input"]>(job.input, artifact)
        const execution = saved ?? (yield* policy.forInput(input))

        return {
          execution,
          invoke: (claim: Model.Claim) =>
            execute(job, implementation, input, claim, retry).pipe(
              Effect.catchTags({
                Invalid: () =>
                  Effect.succeed(Model.Settlement.Failure({ failure: "InvalidData", result: null }))
              })
            )
        }
      })
    }
  })
})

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
  ) => Effect.Effect<Handle.Of<this>, SubmitError, Client | I["EncodingServices"]>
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
  const contract: Job<string, number, I, S, E> = {
    name,
    version,
    queue,
    input,
    success,
    error,
    submit: (...args) => Handle.submit(contract, args[0], args[1]),
    run: (id: string) => Handle.make(contract, id),
    handle: (implementation, policy = {}) => handler(contract, implementation, policy)
  }

  return Object.freeze(contract)
}
