import { PlaygroundError } from "@effect-jobs/playground-contracts/Services"
import { Cause, Effect, References } from "effect"

const statuses = {
  "invalid-request": 400,
  "not-found": 404,
  "sandbox-expired": 401,
  "stale-generation": 409,
  "limit-reached": 429,
  "capability-unavailable": 501,
  unavailable: 503
} as const

export const response = (value: unknown, status = 200) =>
  Response.json(value, {
    status,
    headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" }
  })

type Boundary =
  | "application"
  | "command"
  | "repair"
  | "read"
  | "read-storage"
  | "live-hint"
  | "upgrade"

// Callers supply fixed operation and outcome labels, never request or provider data.
export const diagnostic = (boundary: Boundary, operation: string, outcome: string) =>
  Effect.logWarning({ event: "playground.http", boundary, operation, outcome }).pipe(
    Effect.provideService(References.CurrentLogAnnotations, {}),
    Effect.provideService(References.CurrentLogSpans, [])
  )

const singleFailure = <E>(cause: Cause.Cause<E>) => {
  const reason = cause.reasons.length === 1 ? cause.reasons[0] : undefined
  return reason !== undefined && Cause.isFailReason(reason) ? reason.error : undefined
}

const causeOutcome = <E>(cause: Cause.Cause<E>) => {
  if (Cause.hasInterrupts(cause)) {
    return "mixed-interruption"
  }
  if (Cause.hasDies(cause)) {
    return "defect"
  }
  return cause.reasons.length === 1 ? "typed-failure" : "unexpected-cause"
}

export const reportFailure = <E>(
  boundary: Boundary,
  operation: string,
  cause: Cause.Cause<E>
) => {
  if (Cause.hasInterruptsOnly(cause)) {
    return Effect.void
  }
  const failure = singleFailure(cause)
  return diagnostic(
    boundary,
    operation,
    failure instanceof PlaygroundError ? failure.code : causeOutcome(cause)
  )
}

// Recovery may be skipped when an interrupted fiber runs a failing finalizer.
export const reportInterrupted = <E>(
  boundary: Boundary,
  operation: string,
  cause: Cause.Cause<E>
) =>
  Cause.hasInterrupts(cause) ? reportFailure(boundary, operation, cause) : Effect.void

export const recover =
  (boundary: Boundary, operation: string) =>
  <A, R>(effect: Effect.Effect<A, PlaygroundError, R>) =>
    effect.pipe(
      Effect.onError((cause) => reportInterrupted(boundary, operation, cause)),
      Effect.catchCause((cause) => {
        if (Cause.hasInterrupts(cause)) {
          return Effect.failCause(cause)
        }
        const failure = singleFailure(cause)
        if (failure instanceof PlaygroundError && failure.code !== "unavailable") {
          return Effect.succeed(response({ code: failure.code }, statuses[failure.code]))
        }
        return Effect.as(
          reportFailure(boundary, operation, cause),
          response({ code: "unavailable" }, 503)
        )
      })
    )

export const commandResponse = (
  boundary: "command" | "repair",
  operation: string,
  result: { readonly _tag: string }
) =>
  result._tag === "OutcomeUnknown"
    ? Effect.as(diagnostic(boundary, operation, "outcome-unknown"), response(result, 202))
    : Effect.succeed(response(result))
