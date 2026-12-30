import { Cause, Context, Effect, Option, Semaphore, Supervisor } from "effect"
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
  readonly fiber: number
  readonly overlapping: boolean
  children: number
  open: boolean
  failed: boolean
}

class Owner extends Context.Service<Owner, Boundary>()("effect-jobs/storage/Owner") {}

/** The application can catch a producer error. Only the transaction owner may clear it by rolling back. */
const guard = <A, E, R>(level: object, body: Effect.Effect<A, E, R>, overlapping: boolean) =>
  Effect.flatMap(Effect.fiberId, (fiber) => {
    const owner: Boundary = {
      level,
      fiber,
      overlapping,
      children: 0,
      open: true,
      failed: false,
      lock: Semaphore.makeUnsafe(1)
    }

    // The application uses Drizzle directly. Its statements share the driver's
    // savepoint stack but do not acquire our semaphore. Track live forks without
    // retaining any fibers or replacing the application's own supervisor.
    const tracker: Supervisor.Supervisor = {
      onStart: () => {
        owner.children++
      },
      onEnd: () => {
        owner.children--
      },
      onBlock: () => {},
      onUnblock: () => {}
    }

    return Effect.provideService(body, Owner, owner).pipe(
      Effect.updateService(Supervisor.Supervisor, (current) =>
        current ? Supervisor.combine(current, tracker) : tracker
      ),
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

    const run = (overlapping: boolean) =>
      driver.begin(
        Effect.gen(function* () {
          const level = yield* driver.current

          if (!level) {
            return yield* new TransactionRequired({ reason: "missing" })
          }

          return yield* guard(level, body, overlapping)
        })
      )

    if (Option.isNone(outer)) {
      return yield* run(false)
    }

    // A concurrent sibling submit must not enter this savepoint and be rolled back with it.
    const frame = outer.value
    const fiber = yield* Effect.fiberId

    return yield* frame.lock.withPermit(
      Effect.suspend(() => {
        if (!frame.open || frame.failed) {
          return Effect.fail(new TransactionRequired({ reason: frame.open ? "rollback-only" : "ended" }))
        }

        // A rollback can also undo a sibling's domain write. Propagate
        // overlap through deeper savepoints even if a nested error is caught.
        const overlapping = frame.overlapping || frame.fiber !== fiber || frame.children > 0

        return run(overlapping).pipe(
          Effect.onError((cause) =>
            Effect.sync(() => {
              // A rejected savepoint rollback cannot certify the outer transaction.
              if (
                overlapping ||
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

    if (Option.isNone(owner)) {
      // Check for a stale or mixed driver scope even without a jobs owner.
      yield* driver.current

      return yield* new TransactionRequired({ reason: "missing" })
    }

    const frame = owner.value

    // Include level validation and interrupted permit acquisition. A caller
    // can recover from a timeout just as it can catch a typed enqueue error.
    return yield* Effect.gen(function* () {
      if ((yield* driver.current) !== frame.level) {
        return yield* new TransactionRequired({ reason: "missing" })
      }

      return yield* frame.lock.withPermit(
        Effect.suspend<A, E | TransactionRequired, R>(() => {
          if (!frame.open || frame.failed) {
            return Effect.fail(new TransactionRequired({ reason: frame.open ? "rollback-only" : "ended" }))
          }

          return body
        })
      )
    }).pipe(
      Effect.onError(() =>
        Effect.sync(() => {
          frame.failed = true
        })
      )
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
