import { Cause, Context, Effect, Exit, Option, Semaphore } from "effect"
import { TransactionRequired, StorageError } from "../core/Errors.js"
import type { Mode, OperationError } from "../core/Store.js"

export type Transaction = <A, E, R>(body: Effect.Effect<A, E, R>) => Effect.Effect<A, E | OperationError, R>

/** A driver owns its connection. `current` returns the exact active transaction level. */
export interface Driver {
  readonly defaultMode: Mode
  readonly current: Effect.Effect<object | undefined, TransactionRequired>
  readonly begin: Transaction
  /** Must be durable in the same commit, or backed by an independent scheduler. */
  readonly wake?: (at: number) => Effect.Effect<void, StorageError>
}

export interface Service {
  readonly defaultMode: Mode
  readonly transaction: Transaction
  readonly standalone: Transaction
  readonly joined: Transaction
  readonly wake: (at: number) => Effect.Effect<void, StorageError>
}

interface Boundary {
  readonly level: object
  readonly lock: Semaphore.Semaphore
  open: boolean
  failed: boolean
}

class Owner extends Context.Service<Owner, Boundary>()("effect-jobs/storage/Owner") {}

/** The application can catch a producer error. Only the transaction owner may clear it by rolling back. */
export const guard = <A, E, R>(level: object, body: Effect.Effect<A, E, R>) =>
  Effect.suspend(() => {
    const owner: Boundary = { level, open: true, failed: false, lock: Semaphore.makeUnsafe(1) }

    return Effect.provideService(body, Owner, owner).pipe(
      Effect.onExit(() =>
        owner.lock.withPermit(
          Effect.sync(() => {
            owner.open = false
          })
        )
      ),
      Effect.filterOrFail(
        () => !owner.failed,
        () => new TransactionRequired({ reason: "rollback-only" })
      )
    )
  })

export const make = (driver: Driver): Service => {
  const standalone: Transaction = Effect.fnUntraced(function* <A, E, R>(body: Effect.Effect<A, E, R>) {
    if ((yield* driver.current) || Option.isSome(yield* Effect.serviceOption(Owner))) {
      return yield* new TransactionRequired({ reason: "active" })
    }

    return yield* driver.begin(body)
  })

  const transaction: Transaction = Effect.fnUntraced(function* <A, E, R>(body: Effect.Effect<A, E, R>) {
    const level = yield* driver.current
    const outer = yield* Effect.serviceOption(Owner)

    if (Option.isSome(outer) && level !== outer.value.level) {
      return yield* new TransactionRequired({ reason: "active" })
    }

    const run = driver.begin(
      Effect.gen(function* () {
        const level = yield* driver.current

        if (!level) {
          return yield* new TransactionRequired({ reason: "missing" })
        }

        return yield* guard(level, body)
      })
    )

    if (Option.isNone(outer)) {
      return yield* run
    }

    // A concurrent sibling submit must not enter this savepoint and be rolled back with it.
    const frame = outer.value

    return yield* frame.lock.withPermit(
      Effect.suspend(() => {
        if (!frame.open || frame.failed) {
          return Effect.fail(new TransactionRequired({ reason: frame.open ? "rollback-only" : "ended" }))
        }

        return run.pipe(
          Effect.onError((cause) =>
            Effect.sync(() => {
              // A rejected savepoint rollback cannot certify the outer transaction.
              if (
                cause.reasons.some(
                  (reason) =>
                    Cause.isFailReason(reason) &&
                    reason.error instanceof StorageError &&
                    reason.error.outcome === "Unknown"
                )
              ) {
                frame.failed = true
              }
            })
          )
        )
      })
    )
  })

  const joined: Transaction = Effect.fnUntraced(function* <A, E, R>(body: Effect.Effect<A, E, R>) {
    const owner = yield* Effect.serviceOption(Owner)
    const level = yield* driver.current

    if (Option.isNone(owner) || !level || level !== owner.value.level) {
      return yield* new TransactionRequired({ reason: "missing" })
    }

    const frame = owner.value

    return yield* frame.lock.withPermit(
      Effect.suspend<A, E | TransactionRequired, R>(() => {
        if (!frame.open || frame.failed) {
          return Effect.fail(new TransactionRequired({ reason: frame.open ? "rollback-only" : "ended" }))
        }

        return body.pipe(
          Effect.onExit((exit) =>
            Effect.sync(() => {
              if (Exit.isFailure(exit)) {
                frame.failed = true
              }
            })
          )
        )
      })
    )
  })

  return {
    transaction,
    standalone,
    joined,
    defaultMode: driver.defaultMode,
    wake: driver.wake ?? (() => Effect.void)
  }
}
