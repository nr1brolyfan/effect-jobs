import { Context, Data, Effect, Redacted, Schema } from "effect"

export type UserId = typeof UserId.Type
export const UserId = Schema.String.pipe(Schema.brand("UserId"))

export type RegistrationInput = typeof RegistrationInput.Type
export const RegistrationInput = Schema.Struct({
  username: Schema.Redacted(Schema.String),
  password: Schema.Redacted(Schema.String)
})

export type CreatedRegistration = typeof CreatedRegistration.Type
export const CreatedRegistration = Schema.Struct({
  operationId: Schema.String,
  userId: UserId
})

export type KnownCommitKnowledge = typeof KnownCommitKnowledge.Type
export const KnownCommitKnowledge = Schema.Literals(["Committed", "NotCommitted"])

export class RegistrationInputRejected extends Schema.TaggedError<RegistrationInputRejected>()(
  "RegistrationInputRejected",
  { reason: Schema.Literal("malformed") }
) {}

export class RegistrationConfigurationError extends Schema.TaggedError<RegistrationConfigurationError>()(
  "RegistrationConfigurationError",
  { reason: Schema.Literal("invalid-maximum-username-length") }
) {}

export class RegistrationConflict extends Data.TaggedError("RegistrationConflict")<{}> {}

export class RegistrationUnavailable extends Schema.TaggedError<RegistrationUnavailable>()(
  "RegistrationUnavailable",
  { commitKnowledge: KnownCommitKnowledge }
) {}

export class RegistrationOutcomeUnknown extends Schema.TaggedError<RegistrationOutcomeUnknown>()(
  "RegistrationOutcomeUnknown",
  { commitKnowledge: Schema.Literal("Unknown") }
) {}

export type RegistrationStoreFailure =
  | RegistrationConflict
  | RegistrationUnavailable
  | RegistrationOutcomeUnknown

export type RegistrationFailure = RegistrationInputRejected | RegistrationStoreFailure

export interface RegistrationService {
  readonly create: (
    input: RegistrationInput
  ) => Effect.Effect<CreatedRegistration, RegistrationFailure>
}

export class Registration extends Context.Service<Registration, RegistrationService>()(
  "effect-auth/ai-docs/Registration"
) {}

export interface RegistrationStoreService {
  // This fixture owns the transaction. Success acknowledges commit, before the
  // service decodes the returned record; the value is not a provisional result.
  readonly create: (
    input: RegistrationInput
  ) => Effect.Effect<unknown, RegistrationStoreFailure>
}

export class RegistrationStore extends Context.Service<
  RegistrationStore,
  RegistrationStoreService
>()("effect-auth/ai-docs/RegistrationStore") {}

export type AuthenticationDecision = Data.TaggedEnum<{
  Allow: { readonly userId: UserId }
  Reject: {}
}>

export const AuthenticationDecision = Data.taggedEnum<AuthenticationDecision>()

export const redactedPassword = Redacted.make("correct horse battery staple")
