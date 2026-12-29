import { Cause, Effect, Exit, References, type Scope } from "effect"
import { HttpServerRequest, HttpServerResponse } from "effect/http"
import type { CommitKnowledge } from "./Billing.js"
import {
  admitDevelopment,
  AdmissionRejected,
  decodeRequest,
  OperationUnconfirmed,
  type IssueRequest
} from "./Domain.js"

export const handleIssue = <WakeError, WakeRequirements, IssueError, IssueRequirements>(
  getWake: () => {
    readonly prearm: () => Effect.Effect<void, WakeError, WakeRequirements>
    readonly wake: () => Effect.Effect<void, WakeError, WakeRequirements>
  },
  issue: (
    tenantId: string,
    input: IssueRequest,
    reportCommit: (knowledge: CommitKnowledge) => void
  ) => Effect.Effect<{ readonly jobId: string }, IssueError, IssueRequirements | Scope.Scope>
) =>
  Effect.suspend(() => {
    let commit: "not-committed" | CommitKnowledge = "not-committed"
    let wake: "not-attempted" | "unconfirmed" | "acknowledged" = "not-attempted"
    let phase: "admission" | "prearm" | "issue" | "wake" | "response" = "admission"

    return Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest

      if (request.method !== "POST" || request.url !== "/issue") {
        return HttpServerResponse.empty({ status: 404 })
      }

      const tenantId = yield* admitDevelopment(request.headers["authorization"] ?? "")
      const input = yield* request.json.pipe(Effect.flatMap(decodeRequest))
      phase = "prearm"
      const coordinator = getWake()

      yield* coordinator.prearm().pipe(
        Effect.timeout("2 seconds"),
        Effect.mapError(() => new OperationUnconfirmed())
      )

      phase = "issue"

      const result = yield* Effect.scoped(
        issue(tenantId, input, (knowledge) => {
          commit = knowledge
        })
      ).pipe(
        Effect.mapError((error) => (error instanceof AdmissionRejected ? error : new OperationUnconfirmed()))
      )

      phase = "wake"
      // The durable repair wake already exists. This nudge only shortens latency.
      wake = "unconfirmed"

      yield* coordinator.wake().pipe(
        Effect.timeout("1 second"),
        Effect.tap(() =>
          Effect.sync(() => {
            wake = "acknowledged"
          })
        ),
        Effect.catch(() => Effect.void)
      )

      phase = "response"

      return HttpServerResponse.jsonUnsafe(result, { status: 202 })
    }).pipe(
      Effect.catchTags({
        AdmissionRejected: () => Effect.succeed(HttpServerResponse.empty({ status: 403 })),
        OperationUnconfirmed: () => Effect.succeed(HttpServerResponse.empty({ status: 503 }))
      }),
      Effect.catch(() => Effect.succeed(HttpServerResponse.empty({ status: 400 }))),
      Effect.onExit((exit) => {
        const status = Exit.isSuccess(exit) ? exit.value.status : "no-response"

        const outcome = Exit.isSuccess(exit)
          ? "response-prepared"
          : Cause.hasInterruptsOnly(exit.cause)
            ? "interrupted"
            : "failed"

        const log =
          status === 503 || status === "no-response" || wake === "unconfirmed"
            ? Effect.logWarning
            : Effect.logInfo

        return log("billing issue completed").pipe(
          Effect.annotateLogs({ phase, commit, wake, status, outcome }),
          Effect.provideService(References.CurrentLogAnnotations, {})
        )
      })
    )
  })
