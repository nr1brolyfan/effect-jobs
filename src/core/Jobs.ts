import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Function from "effect/Function"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Ref from "effect/Ref"
import * as Schema from "effect/Schema"
import * as Catalog from "./Catalog.ts"
import { Client } from "./Client.ts"
import * as Codec from "./Codec.ts"
import { Invalid, StorageError } from "./Errors.ts"
import { Mode, Store, type OperationError } from "./Store.ts"
import * as Telemetry from "./Telemetry.ts"

export { make, add, type Group, type Installation } from "./Catalog.ts"
export { Admin } from "./Admin.ts"
export { Diagnostics, DiagnosticOptions } from "./Diagnostics.ts"
export { CleanupOptions, type Cleanup, type CleanupReport } from "./Cleanup.ts"
export { Audit, Receipt, type Change, type Retry as RetryOptions } from "./Operation.ts"
export { Client } from "./Client.ts"
export { Store } from "./Store.ts"
export { Worker, worker, drain, run, type WorkerOptions, type DrainOptions, type Report } from "./Worker.ts"
export * from "./Errors.ts"

export interface ClientOptions {
  readonly mode?: Mode
}

export const client = <J extends Codec.Contract>(
  catalog: Catalog.Group<J> | J,
  options: ClientOptions = {}
) =>
  Layer.effect(
    Client,
    Effect.gen(function* () {
      const storage = yield* Store

      const { jobs, validate } = Catalog.entries<J>(catalog)
      const mode = options.mode ?? storage.defaultMode

      yield* Effect.fail(new Invalid({ field: "mode" })).pipe(
        Effect.when(Effect.succeed(!Schema.is(Mode)(mode)))
      )

      yield* validate

      yield* Effect.forEach(jobs, Codec.validate, { discard: true })

      return Client.of({ storage, mode, contracts: new Set(jobs) })
    })
  )

/** Confirm an uncertain outer commit using the successful body value in a fresh read. */
export interface TransactionOptions<A, E = never, R = never> {
  /** Read fresh evidence unique to this write. Only true confirms the provisional result. */
  readonly verify: (value: A) => Effect.Effect<boolean, E, R>
}

const uncertainCommit = ({ reasons }: Cause.Cause<unknown>) => {
  const [reason] = reasons

  return (
    reasons.length === 1 &&
    reason !== undefined &&
    Cause.isFailReason(reason) &&
    reason.error instanceof StorageError &&
    reason.error.operation === "transaction" &&
    reason.error.outcome === "Unknown"
  )
}

const verified = <A, E, R, E2, R2>(
  storage: Store["Service"],
  body: Effect.Effect<A, E, R>,
  options: TransactionOptions<A, E2, R2>
) =>
  Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      // Local to this evaluation, including when the same Effect runs concurrently.
      const prepared = yield* Ref.make(Option.none<A>())
      const write = storage.transaction(body, (value) => Ref.set(prepared, Option.some(value)))

      return yield* Effect.catchCause(restore(write), (cause) =>
        Effect.flatMap(Ref.get(prepared), (candidate) =>
          Option.match(
            Option.filter(candidate, () => uncertainCommit(cause)),
            {
              onNone: () => Effect.failCause(cause),
              onSome: (value) => {
                const check = Effect.suspend(() => options.verify(value)).pipe(
                  Telemetry.invoke,
                  Telemetry.observe("Jobs.transaction.verify")
                )

                return restore(check).pipe(
                  // A fresh read can lose its own acknowledgement with the same
                  // error. Keep both observations even when they compare equal.
                  Effect.catchCause((failure) =>
                    Effect.failCause(
                      Cause.fromReasons<OperationError | E | E2>([...cause.reasons, ...failure.reasons])
                    )
                  ),
                  Effect.filterOrElse(
                    (confirmed) => confirmed === true,
                    () => Effect.failCause(cause)
                  ),
                  Effect.andThen(Effect.annotateCurrentSpan("jobs.transaction.outcome", "reconciled")),
                  Effect.as(value)
                )
              }
            }
          )
        )
      )
    })
  )

// Keep a single generic call signature: overloaded callbacks lose all three
// Effect channels when supplied directly to body.pipe(Jobs.transaction).
type Transaction = <A, E, R, Input>(
  input: Input & (Effect.Effect<A, E, R> | TransactionOptions<A, E, R>)
) => Input extends Effect.Effect<unknown, unknown, unknown>
  ? Effect.Effect<A, E | OperationError, R | Client>
  : <E2, R2>(body: Effect.Effect<A, E2, R2>) => Effect.Effect<A, E | E2 | OperationError, R | R2 | Client>

const dispatch: Transaction = Function.dual(
  (args) => Effect.isEffect(args[0]),
  <A, E, R, E2, R2>(body: Effect.Effect<A, E, R>, options?: TransactionOptions<A, E2, R2>) =>
    Effect.flatMap(Client, (client) => {
      const joined = body.pipe(Telemetry.invoke, Effect.provideService(Client, { ...client, mode: "joined" }))

      return Option.match(Option.fromUndefinedOr(options), {
        onNone: () => client.storage.transaction(joined),
        onSome: (config) => verified(client.storage, joined, config)
      })
    }).pipe(Telemetry.observe("Jobs.transaction"))
)

// Effect.fn forwards application arguments after the body. Keep them out of the verification options.
/** Use `body.pipe(Jobs.transaction)` to join writes. Only the outer owner can use `Jobs.transaction({ verify })`. */
export const transaction: Transaction = (input) => dispatch(input)
