/**
 * @title Persistence mutation boundaries
 *
 * The adapter owns commit knowledge and preserves transaction lifecycle failures.
 * This registration fixture stages the domain writes, exact receipt and any
 * required audit/job writes in one transaction. See the architecture decisions
 * (D6) for the actual jobs transaction contract.
 */
import { Cause, Effect, Exit, Option } from "effect"
import {
  RegistrationOutcomeUnknown,
  type CreatedRegistration,
  type RegistrationConflict,
  type RegistrationUnavailable
} from "../fixtures/Auth.js"

export interface Transaction {
  // Staging has no commit authority. Its typed failures refer to the uncommitted command.
  readonly execute: Effect.Effect<
    CreatedRegistration,
    RegistrationConflict | RegistrationUnavailable
  >
  // Finite control calls. The driver reports a known outcome only with proof,
  // and reports a lost acknowledgement as RegistrationOutcomeUnknown.
  readonly commit: Effect.Effect<
    void,
    RegistrationUnavailable | RegistrationOutcomeUnknown
  >
  readonly rollback: Effect.Effect<void, RegistrationUnavailable>
  // Release/discard is safe even if COMMIT was sent and the connection is unusable.
  // Cleanup defects still reach the caller and do not establish rollback.
  readonly release: Effect.Effect<void>
}

export const mutate = (acquire: Effect.Effect<Transaction, RegistrationUnavailable>) =>
  Effect.acquireUseRelease(
    acquire,
    (transaction) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          // Rollback belongs to staging failure, before COMMIT starts.
          const value = yield* restore(transaction.execute).pipe(
            Effect.onExit((exit) =>
              Exit.isFailure(exit) ? transaction.rollback : Effect.void
            )
          )
          const commit = yield* Effect.exit(restore(transaction.commit))
          if (Exit.isSuccess(commit)) return value

          // Interruption or a defect can leave no typed response. Keep the
          // original reasons and explicitly record the unconfirmed outcome.
          const cause = Cause.hasFails(commit.cause)
            ? commit.cause
            : Cause.combine(
                commit.cause,
                Cause.fail(new RegistrationOutcomeUnknown({ commitKnowledge: "Unknown" }))
              )
          return yield* Effect.failCause(cause)
        })
      ),
    (transaction) => transaction.release
  )

// A later caller may look up the exact operation's receipt, read-only. Missing
// evidence leaves the outcome Unknown; only proven NotCommitted plus a separate
// replay-safety contract permits another write.
export const reconcile = <E, R>(
  operationId: string,
  readExactReceipt: (
    operationId: string
  ) => Effect.Effect<Option.Option<CreatedRegistration>, E, R>
) =>
  Effect.gen(function* () {
    const unknown = new RegistrationOutcomeUnknown({ commitKnowledge: "Unknown" })
    const receipt = yield* readExactReceipt(operationId).pipe(
      Effect.mapError(() => unknown)
    )
    if (Option.isNone(receipt) || receipt.value.operationId !== operationId) {
      return yield* unknown
    }
    return receipt.value
  })
