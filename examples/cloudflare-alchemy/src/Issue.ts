import * as Boolean from "effect/Boolean"
import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import * as Match from "effect/Match"
import * as MutableRef from "effect/MutableRef"
import * as References from "effect/References"
import type * as Scope from "effect/Scope"
import type { CommitKnowledge } from "./Billing.js"
import {
  admitDevelopment,
  AdmissionRejected,
  decodeRequest,
  OperationUnconfirmed,
  type IssueRequest
} from "./Domain.js"

const issueError = Match.type<unknown>().pipe(
  Match.when(Match.instanceOf(AdmissionRejected), (rejection) => rejection),
  Match.orElse(() => new OperationUnconfirmed())
)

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
    const commit = MutableRef.make<"not-committed" | CommitKnowledge>("not-committed")
    const wake = MutableRef.make<"not-attempted" | "unconfirmed" | "acknowledged">("not-attempted")
    const phase = MutableRef.make<"admission" | "prearm" | "issue" | "wake" | "response">("admission")

    return Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest

      return yield* Boolean.match(request.method === "POST" && request.url === "/issue", {
        onFalse: () => Effect.succeed(HttpServerResponse.empty({ status: 404 })),
        onTrue: () =>
          Effect.gen(function* () {
            const tenantId = yield* admitDevelopment(request.headers["authorization"] ?? "")
            const input = yield* request.json.pipe(Effect.flatMap(decodeRequest))
            MutableRef.set(phase, "prearm")
            const coordinator = getWake()

            yield* coordinator.prearm().pipe(
              Effect.timeout("2 seconds"),
              Effect.mapError(() => new OperationUnconfirmed())
            )

            MutableRef.set(phase, "issue")

            const result = yield* Effect.scoped(
              issue(tenantId, input, (knowledge) => {
                MutableRef.set(commit, knowledge)
              })
            ).pipe(Effect.mapError(issueError))

            MutableRef.set(phase, "wake")
            // The durable repair wake already exists. This nudge only shortens latency.
            MutableRef.set(wake, "unconfirmed")

            yield* coordinator.wake().pipe(
              Effect.timeout("1 second"),
              Effect.tap(() =>
                Effect.sync(() => {
                  MutableRef.set(wake, "acknowledged")
                })
              ),
              Effect.catch(() => Effect.void)
            )

            MutableRef.set(phase, "response")

            return HttpServerResponse.jsonUnsafe(result, { status: 202 })
          })
      })
    }).pipe(
      Effect.catchTags({
        AdmissionRejected: () => Effect.succeed(HttpServerResponse.empty({ status: 403 })),
        OperationUnconfirmed: () => Effect.succeed(HttpServerResponse.empty({ status: 503 }))
      }),
      Effect.catch(() => Effect.succeed(HttpServerResponse.empty({ status: 400 }))),
      Effect.onExit((exit) => {
        const { status, outcome } = Exit.match(exit, {
          onSuccess: (response) => ({ status: response.status, outcome: "response-prepared" }),
          onFailure: (cause) => ({
            status: "no-response",
            outcome: Boolean.match(Cause.hasInterruptsOnly(cause), {
              onTrue: () => "interrupted",
              onFalse: () => "failed"
            })
          })
        })

        const wakeStatus = MutableRef.get(wake)

        const log = Boolean.match(
          status === 503 || status === "no-response" || wakeStatus === "unconfirmed",
          {
            onTrue: () => Effect.logWarning,
            onFalse: () => Effect.logInfo
          }
        )

        return log("billing issue completed").pipe(
          Effect.annotateLogs({
            phase: MutableRef.get(phase),
            commit: MutableRef.get(commit),
            wake: wakeStatus,
            status,
            outcome
          }),
          Effect.provideService(References.CurrentLogAnnotations, {})
        )
      })
    )
  })
