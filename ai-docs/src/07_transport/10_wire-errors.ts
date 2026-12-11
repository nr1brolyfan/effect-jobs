/**
 * @title Explicit domain-to-wire projection
 */
import { Match, Schema } from "effect"
import { KnownCommitKnowledge, type RegistrationFailure } from "../fixtures/Auth.js"

export type RegistrationWireError = typeof RegistrationWireError.Type
export const RegistrationWireError = Schema.Union([
  Schema.TaggedStruct("RegistrationValidationError", {
    reason: Schema.Literal("malformed")
  }),
  Schema.TaggedStruct("RegistrationConflictError", {
    field: Schema.Literal("username")
  }),
  Schema.TaggedStruct("RegistrationUnavailableError", {
    commitKnowledge: KnownCommitKnowledge
  }),
  Schema.TaggedStruct("RegistrationOutcomeUnconfirmedError", {})
])

export const toRegistrationWireError = (
  error: RegistrationFailure
): RegistrationWireError =>
  Match.value(error).pipe(
    Match.when({ _tag: "RegistrationInputRejected" }, () => ({
      _tag: "RegistrationValidationError" as const,
      reason: "malformed" as const
    })),
    Match.when({ _tag: "RegistrationConflict" }, () => ({
      _tag: "RegistrationConflictError" as const,
      field: "username" as const
    })),
    Match.when({ _tag: "RegistrationOutcomeUnknown" }, () => ({
      _tag: "RegistrationOutcomeUnconfirmedError" as const
    })),
    Match.when({ _tag: "RegistrationUnavailable" }, (failure) => ({
      _tag: "RegistrationUnavailableError" as const,
      // Allowlisted commit knowledge is useful to callers; no replay is implied.
      commitKnowledge: failure.commitKnowledge
    })),
    Match.exhaustive
  )

export const encodeRegistrationWireError = Schema.encodeSync(RegistrationWireError)

/*
// Avoid: domain errors may contain Cause, provider data, messages, or stacks.
return JSON.stringify({ ...domainError })
*/
