/**
 * @title Typed errors, ownership, and Cause
 *
 * Use the typed channel normally. Inspect Cause only when mixed reasons must survive.
 */
import { Cause, Effect, Exit, Match, Schema } from "effect"
import {
  RegistrationConflict,
  RegistrationOutcomeUnknown,
  RegistrationUnavailable,
  type RegistrationStoreFailure
} from "../fixtures/Auth.js"

export class StoreDefect extends Schema.TaggedError<StoreDefect>()("StoreDefect", {}) {}

const sanitizeFailure = Match.type<RegistrationStoreFailure>().pipe(
  Match.tag("RegistrationConflict", () => new RegistrationConflict()),
  Match.tag(
    "RegistrationUnavailable",
    (failure) => new RegistrationUnavailable({ commitKnowledge: failure.commitKnowledge })
  ),
  Match.tag(
    "RegistrationOutcomeUnknown",
    () => new RegistrationOutcomeUnknown({ commitKnowledge: "Unknown" })
  ),
  Match.exhaustive
)

// This adapter already classified commit knowledge. Rebuild each reason with
// safe values, dropping provider details and annotations, even on mixed exits.
export const sanitizeStore = <A, R>(
  operation: Effect.Effect<A, RegistrationStoreFailure, R>
) =>
  Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(restore(operation))
      if (Exit.isSuccess(exit)) return exit.value
      return yield* Effect.failCause(
        Cause.fromReasons(
          exit.cause.reasons.map((reason) => {
            if (Cause.isFailReason(reason))
              return Cause.makeFailReason(sanitizeFailure(reason.error))
            if (Cause.isDieReason(reason)) return Cause.makeDieReason(new StoreDefect())
            return Cause.makeInterruptReason(reason.fiberId)
          })
        )
      )
    })
  )

// For an ordinary single typed conflict, respond in the typed channel.
// Catching a conflict found inside a mixed Cause is not safe recovery.
export const recoverConflict = <A>(
  operation: Effect.Effect<A, RegistrationStoreFailure>
) =>
  operation.pipe(
    Effect.catchTags({ RegistrationConflict: () => Effect.succeed("conflict" as const) })
  )

/*
// Avoid: a mixed Cause is not equivalent to one expected failure found inside it.
effect.pipe(
  Effect.catchCause((cause) =>
    Effect.fail(firstFailure(cause))
  )
)
*/
