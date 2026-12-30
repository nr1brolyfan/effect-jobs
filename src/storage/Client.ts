import * as Array from "effect/Array"
import * as Boolean from "effect/Boolean"
import * as Cause from "effect/Cause"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as MutableRef from "effect/MutableRef"
import * as Option from "effect/Option"
import * as Predicate from "effect/Predicate"
import * as Semaphore from "effect/Semaphore"
import * as Supervisor from "effect/Supervisor"
import { TransactionRequired, StorageError } from "../core/Errors.ts"
import { Rollback, type Mode, type OperationError, type Service as Store } from "../core/Store.ts"

export type Transaction = <A, E, R>(body: Effect.Effect<A, E, R>) => Effect.Effect<A, E | OperationError, R>

/** A driver owns its connection. `current` returns the exact active transaction level. */
export interface Driver {
  readonly identity: object
  readonly defaultMode: Mode
  readonly current: Effect.Effect<object | undefined, TransactionRequired>
  readonly begin: Transaction
  /** One nonlocking, read-only statement on drivers supporting implicit transactions. */
  readonly scan?: Transaction
  /** Must be durable in the same commit, or backed by an independent scheduler. */
  readonly wake?: (at: number) => Effect.Effect<void, StorageError>
}

export interface Service {
  readonly defaultMode: Mode
  readonly transaction: Store["transaction"]
  readonly standalone: Transaction
  readonly scan: Transaction
  readonly joined: Transaction
  readonly wake: (at: number) => Effect.Effect<void, StorageError>
}

interface Boundary {
  readonly identity: object
  readonly level: object
  readonly lock: Semaphore.Semaphore
  readonly fiber: number
  readonly overlapping: () => boolean
  readonly forks: MutableRef.MutableRef<number>
  readonly children: MutableRef.MutableRef<number>
  readonly open: MutableRef.MutableRef<boolean>
  readonly failed: MutableRef.MutableRef<boolean>
}

class Owner extends Context.Service<Owner, Boundary>()("effect-jobs/storage/Owner") {}

/** The application can catch a producer error. Only the transaction owner may clear it by rolling back. */
const guard = <A, E, R>(
  identity: object,
  level: object,
  body: Effect.Effect<A, E, R>,
  overlapping: () => boolean
) =>
  Effect.flatMap(Effect.fiberId, (fiber) => {
    const owner: Boundary = {
      identity,
      level,
      fiber,
      overlapping,
      forks: MutableRef.make(0),
      children: MutableRef.make(0),
      open: MutableRef.make(true),
      failed: MutableRef.make(false),
      lock: Semaphore.makeUnsafe(1)
    }

    // The application uses Drizzle directly. Its statements share the driver's
    // savepoint stack but do not acquire our semaphore. Track live forks without
    // retaining any fibers or replacing the application's own supervisor.
    const onStart: Supervisor.Supervisor["onStart"] = (child) => {
      MutableRef.increment(owner.children)

      // A runtime captured before the savepoint may start a sibling during
      // it, even if the sibling has already finished by rollback time.
      const source = Context.getOption(child.context, Owner)

      Boolean.match(
        Option.exists(source, (frame) => frame === owner),
        {
          onTrue: () => MutableRef.increment(owner.forks),
          onFalse: () => undefined
        }
      )
    }

    const onEnd: Supervisor.Supervisor["onEnd"] = () => {
      MutableRef.decrement(owner.children)
    }

    const onBlock: Supervisor.Supervisor["onBlock"] = () => {}

    const onUnblock: Supervisor.Supervisor["onUnblock"] = () => {}

    const tracker: Supervisor.Supervisor = {
      onStart,
      onEnd,
      onBlock,
      onUnblock
    }

    return Effect.provideService(body, Owner, owner).pipe(
      Effect.provideService(
        Rollback,
        Effect.sync(() => {
          MutableRef.set(owner.failed, true)
        })
      ),
      Effect.updateService(Supervisor.Supervisor, (current) =>
        Option.match(Option.fromNullishOr(current), {
          onNone: () => tracker,
          onSome: (existing) => Supervisor.combine(existing, tracker)
        })
      ),
      Effect.onExit(() =>
        owner.lock.withPermit(
          Effect.sync(() => {
            MutableRef.set(owner.open, false)
          })
        )
      ),
      Effect.filterOrFail(
        () => !MutableRef.get(owner.failed),
        () => new TransactionRequired({ reason: "rollback-only" })
      )
    )
  })

const active = () => new TransactionRequired({ reason: "active" })
const missing = () => new TransactionRequired({ reason: "missing" })

const withFrame = <A, E, R>(frame: Boundary, run: () => Effect.Effect<A, E, R>) =>
  frame.lock.withPermit(
    Effect.suspend<A, E | TransactionRequired, R>(() =>
      Boolean.match(MutableRef.get(frame.open), {
        onFalse: () => Effect.fail(new TransactionRequired({ reason: "ended" })),
        onTrue: () =>
          Boolean.match(MutableRef.get(frame.failed), {
            onTrue: () => Effect.fail(new TransactionRequired({ reason: "rollback-only" })),
            onFalse: run
          })
      })
    )
  )

export const make = (driver: Driver): Service => {
  const independent = (run: Transaction): Transaction =>
    Effect.fnUntraced(function* <A, E, R>(body: Effect.Effect<A, E, R>) {
      yield* driver.current.pipe(Effect.filterOrFail(Predicate.isUndefined, active))
      yield* Effect.serviceOption(Owner).pipe(Effect.filterOrFail(Option.isNone, active))

      return yield* run(body)
    })

  const transaction: Store["transaction"] = Effect.fnUntraced(function* <A, E, R>(
    body: Effect.Effect<A, E, R>,
    prepared?: (value: A) => Effect.Effect<void>
  ) {
    const level = yield* driver.current

    const outer = yield* Effect.serviceOption(Owner).pipe(
      Effect.filterOrFail(
        (owner) =>
          Option.isNone(owner) || (driver.identity === owner.value.identity && level === owner.value.level),
        active
      )
    )

    yield* Effect.fail(new TransactionRequired({ reason: "outermost" })).pipe(
      Effect.when(Effect.succeed(prepared !== undefined && (level !== undefined || Option.isSome(outer))))
    )

    const run = (overlapping: () => boolean) =>
      driver.begin(
        Effect.gen(function* () {
          const current = yield* driver.current.pipe(Effect.filterOrFail(Predicate.isNotUndefined, missing))

          const value = yield* guard(driver.identity, current, body, overlapping)

          yield* prepared?.(value) ?? Effect.void

          return value
        })
      )

    return yield* Option.match(outer, {
      onNone: () => run(() => false),
      // A concurrent sibling submit must not enter this savepoint and be rolled back with it.
      onSome: (frame) =>
        Effect.flatMap(Effect.fiberId, (fiber) =>
          withFrame(frame, () => {
            // Propagate overlap through deeper savepoints even if a nested error is caught.
            const alreadyConcurrent = frame.fiber !== fiber || MutableRef.get(frame.children) > 0
            const before = MutableRef.get(frame.forks)

            const overlapping = () =>
              alreadyConcurrent || before !== MutableRef.get(frame.forks) || frame.overlapping()

            return run(overlapping).pipe(
              Effect.onError((cause) =>
                Effect.sync(() => {
                  // A rejected savepoint rollback cannot certify the outer transaction.
                  const uncertain =
                    overlapping() ||
                    Array.some(
                      cause.reasons,
                      (reason) =>
                        Cause.isFailReason(reason) &&
                        reason.error instanceof StorageError &&
                        reason.error.outcome === "Unknown"
                    )

                  MutableRef.update(frame.failed, (failed) => failed || uncertain)
                })
              )
            )
          })
        )
    })
  })

  const joined: Transaction = Effect.fnUntraced(function* <A, E, R>(body: Effect.Effect<A, E, R>) {
    const owner = yield* Effect.serviceOption(Owner)

    return yield* Option.match(owner, {
      // Check for a stale or mixed driver scope even without a jobs owner.
      onNone: () => Effect.andThen(driver.current, () => Effect.fail(missing())),
      // Include level validation and interrupted permit acquisition in rollback protection.
      onSome: (frame) =>
        Effect.gen(function* () {
          yield* Effect.succeed(driver.identity).pipe(
            Effect.filterOrFail((identity) => identity === frame.identity, active)
          )

          yield* driver.current.pipe(Effect.filterOrFail((level) => level === frame.level, missing))

          return yield* withFrame(frame, () => body)
        }).pipe(
          Effect.onError(() =>
            Effect.sync(() => {
              MutableRef.set(frame.failed, true)
            })
          )
        )
    })
  })

  return {
    transaction,
    standalone: independent(driver.begin),
    scan: independent(driver.scan ?? driver.begin),
    joined,
    defaultMode: driver.defaultMode,
    wake: driver.wake ?? (() => Effect.void)
  }
}
