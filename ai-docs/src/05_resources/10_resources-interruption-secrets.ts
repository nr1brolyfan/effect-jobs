/**
 * @title Resources, secrets, and interruption
 */
import { Duration, Effect, Fiber, Redacted, Schema, type Cause } from "effect"

declare const acquireSecret: Effect.Effect<Uint8Array>
declare const verifySecret: (
  secret: Redacted.Redacted<Uint8Array>
) => Effect.Effect<boolean, VerifyUnavailable>

class VerifyUnavailable extends Schema.TaggedError<VerifyUnavailable>()(
  "VerifyUnavailable",
  {}
) {}

export const verify = Effect.fnUntraced(function* () {
  return yield* Effect.acquireUseRelease(
    acquireSecret.pipe(Effect.map(Redacted.make)),
    verifySecret,
    (redacted) => Effect.sync(() => Redacted.value(redacted).fill(0))
  )
})

interface Lease {
  readonly id: string
}

// The adapter enforces the deadline during the borrow and owns partial acquisition.
declare const acquireLease: (
  budget: Duration.Duration
) => Effect.Effect<Lease, Cause.TimeoutError>
declare const useLease: (lease: Lease) => Effect.Effect<string>
// The adapter bounds both calls. Release ends the borrow; it does not prove rollback.
declare const commitLease: (lease: Lease) => Effect.Effect<void>
declare const releaseLease: (lease: Lease) => Effect.Effect<void>

export const leased = Effect.acquireUseRelease(
  acquireLease(Duration.seconds(2)),
  (lease) =>
    Effect.gen(function* () {
      const result = yield* useLease(lease)
      // Only the finite state transition is masked; release still runs on interruption.
      yield* commitLease(lease).pipe(Effect.uninterruptible)
      return result
    }),
  releaseLease
)

declare const worker: Effect.Effect<number>

export const supervisedWorker = Effect.scoped(
  Effect.gen(function* () {
    // The child is interrupted automatically when this scope closes.
    const fiber = yield* Effect.forkScoped(worker)
    return yield* Fiber.join(fiber)
  })
)

// Prefer scoped fibers and scoped resources. Detached fibers need an explicit
// application-lifetime owner. Do not promise zeroization of JavaScript strings
// or provider/native copies that this scope does not own.
