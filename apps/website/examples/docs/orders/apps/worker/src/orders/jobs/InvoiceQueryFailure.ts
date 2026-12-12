// Native SQL APIs are intentionally pinned to Effect 4.1.3 by this checked example.
// @effect-diagnostics unstableApiUsage:off
import { Cause, Match } from "effect"
import { isSqlError } from "effect/sql/SqlError"

// Drizzle wraps the Effect SQL failure. Classify the driver reason before
// projecting it to a job failure; never persist its message or query parameters.
export const classifyInvoiceQueryFailure = (cause: unknown) => {
  if (!Cause.isCause(cause) || cause.reasons.length !== 1) {
    return "unclassified"
  }

  const [reason] = cause.reasons

  if (!reason || !Cause.isFailReason(reason) || !isSqlError(reason.error)) {
    return "unclassified"
  }

  return Match.value(reason.error.reason).pipe(
    Match.tag(
      "AuthenticationError",
      "AuthorizationError",
      "SqlSyntaxError",
      "UniqueViolation",
      "ConstraintError",
      () => "permanent" as const
    ),
    Match.tag(
      "ConnectionError",
      "DeadlockError",
      "SerializationError",
      "LockTimeoutError",
      "StatementTimeoutError",
      () => "transient" as const
    ),
    Match.tag("UnknownError", () => "unclassified" as const),
    Match.exhaustive
  )
}
