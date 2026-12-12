import { define as defineFailureCodes } from "../../FailureCode.js"
import { Cause, Data, Effect, Exit, Random, Result, Schema } from "effect"
import { JobPayloadCodecError } from "../../JobContract.js"
import type { EncodedJobPayload } from "../../JobContract.js"
import { JobAddress, ProducerIdentity } from "../../JobIdentity.js"
import {
  JobFinalizations,
  JobOwnership,
  JobSnapshot,
  nextFinalizationNumber,
  finalizationFromFailure
} from "../../JobLifecycle.js"
import { EpochMillis, JobPolicy } from "../../JobPolicy.js"
import { observe, schedulingLag } from "../../JobTelemetry.js"
import type { FlowRuntime, HandlerLookup } from "./Handler.js"
import type {
  ClaimedJob,
  FinalizationReconciliation,
  FinalizationRequest,
  JobStoreService
} from "../../JobStore.js"
import { FinalizationResult } from "../../JobStore.js"
import type { JobFinalization } from "../../JobLifecycle.js"
import { InvalidFlowPlan } from "../flow/Plan.js"
import { FlowResultReadError, makeReader } from "../flow/Results.js"

type AttemptResult = Data.TaggedEnum<{
  InvalidOwnership: {}
  Unsupported: {}
  Abandoned: {}
  Unknown: {}
  Published: {}
  Complete: {}
  Retry: {}
  Dead: {}
  Isolate: {}
}>
const AttemptResult = Data.taggedEnum<AttemptResult>()

class FlowPhaseResponseTimeout extends Data.TaggedError("FlowPhaseResponseTimeout")<{}> {}

class AttemptDependencyTimeout extends Data.TaggedError("AttemptDependencyTimeout")<{
  readonly cause: Cause.TimeoutError
}> {}

const PreparedMetadata = Schema.Struct({
  catalog: JobAddress,
  producer: ProducerIdentity,
  policy: JobPolicy,
  availableAt: EpochMillis.pipe(Schema.optional),
  encoded: Schema.Struct({
    formatVersion: Schema.Literal(1),
    payloadBytes: Schema.declare(
      (value): value is Uint8Array => value instanceof Uint8Array
    ),
    semanticProjectionBytes: Schema.declare(
      (value): value is Uint8Array => value instanceof Uint8Array
    )
  })
})
const policyEquals = Schema.toEquivalence(JobPolicy)

const finalizationFor = (exit: Exit.Exit<unknown, unknown>): JobFinalization | null => {
  if (Exit.isSuccess(exit)) {
    return JobFinalizations.Complete()
  }
  const [reason] = exit.cause.reasons
  if (
    exit.cause.reasons.length !== 1 ||
    reason === undefined ||
    !Cause.isFailReason(reason)
  ) {
    return null
  }
  if (reason.error instanceof JobPayloadCodecError) {
    return JobFinalizations.Isolate({ code: internalCodes.invalid_claimed_artifact })
  }
  if (reason.error instanceof InvalidFlowPlan) {
    return JobFinalizations.Isolate({ code: internalCodes.invalid_flow_plan })
  }
  if (
    reason.error instanceof FlowResultReadError &&
    reason.error.reason !== "unavailable"
  ) {
    return JobFinalizations.Isolate({ code: internalCodes.invalid_flow_result })
  }
  const result = finalizationFromFailure(reason.error)
  return Result.isSuccess(result) ? result.success : null
}

const commitTransition = <E, A>(
  writeEffect: Effect.Effect<FinalizationResult, E>,
  reconcileEffect: Effect.Effect<FinalizationReconciliation, A>,
  budget: number
) => {
  const write = writeEffect.pipe(
    Effect.timeoutOrElse({
      duration: budget,
      orElse: () => Effect.succeed(FinalizationResult.Unknown())
    }),
    observe("finalize", "finalization")
  )
  return Effect.gen(function* () {
    const result = yield* write
    if (result._tag === "Applied") {
      return result
    }
    const reconciled = yield* reconcileEffect.pipe(
      Effect.timeout(budget),
      observe("finalize", "reconciliation")
    )
    // At most one repeat, using the same immutable command and ownership.
    if (reconciled._tag === "StillOwned") {
      return yield* write
    }
    return reconciled._tag === "Applied"
      ? FinalizationResult.Applied()
      : FinalizationResult.Unknown()
  }).pipe(
    observe("finalize", "protocol"),
    Effect.orElseSucceed(() => FinalizationResult.Unknown())
  )
}

/** One attempt deadline covers validation, handler and the entire bounded protocol. */
export const executionFor = <E, F>(
  store: JobStoreService<E>,
  claim: ClaimedJob,
  find: NonNullable<HandlerLookup["findClaim"]>,
  supported: ReadonlyArray<JobAddress>,
  responseBudgetMillis: number,
  flow?: FlowRuntime<F>
): Effect.Effect<void> =>
  Effect.suspend(() => {
    const snapshot = Schema.decodeResult(JobSnapshot, { onExcessProperty: "error" })(
      claim.snapshot
    )
    const owner = Schema.decodeResult(JobOwnership, { onExcessProperty: "error" })(
      claim.ownership
    )
    // Without trustworthy ownership and a full durable budget no write is safe.
    if (Result.isFailure(snapshot) || Result.isFailure(owner)) {
      return Effect.succeed(AttemptResult.InvalidOwnership())
    }
    const before = snapshot.success
    const ownership = owner.success
    if (
      before.state !== "Active" ||
      before.jobId !== ownership.jobId ||
      before.leaseToken !== ownership.leaseToken ||
      before.leaseExpiresAt !== ownership.leaseExpiresAt ||
      before.lifecycleVersion !== ownership.lifecycleVersion
    ) {
      return Effect.succeed(AttemptResult.InvalidOwnership())
    }

    const finalize = Effect.fnUntraced(function* (
      finalization: JobFinalization,
      encoded?: EncodedJobPayload
    ) {
      yield* Effect.annotateCurrentSpan({ "jobs.attempt_phase": "finalization" })
      const command =
        finalization._tag === "Retry" &&
        before.finalizedAttempts + 1 < before.policy.maxFinalizedAttempts &&
        before.policy.retrySchedule._tag === "BackoffV1" &&
        before.policy.retrySchedule.jitter !== "None"
          ? JobFinalizations.Retry({ ...finalization, jitterSample: yield* Random.next })
          : finalization
      const request: FinalizationRequest = Object.freeze({
        ownership: Object.freeze(ownership),
        before: Object.freeze({
          ...before,
          policy: Object.freeze({
            ...before.policy,
            retrySchedule: Object.freeze({ ...before.policy.retrySchedule }),
            completedRetention: Object.freeze({ ...before.policy.completedRetention }),
            deadRetention: Object.freeze({ ...before.policy.deadRetention })
          })
        }),
        finalization: Object.freeze(command)
      })
      yield* Effect.annotateCurrentSpan({ "jobs.requested": finalization._tag })
      if (encoded !== undefined && flow === undefined) {
        return AttemptResult.Unsupported()
      }
      const commit =
        encoded !== undefined && flow !== undefined
          ? commitTransition(
              Effect.suspend(() => flow.finalizeResult(request, encoded)),
              Effect.suspend(() => flow.reconcileResult(request, encoded)),
              responseBudgetMillis
            )
          : commitTransition(
              Effect.suspend(() => store.finalize(request)),
              Effect.suspend(() => store.reconcileFinalization(request)),
              responseBudgetMillis
            )
      return yield* commit.pipe(
        Effect.map((result): AttemptResult =>
          result._tag === "Unknown"
            ? AttemptResult.Unknown()
            : AttemptResult[finalization._tag]()
        )
      )
    })
    return Effect.gen(function* () {
      yield* Effect.annotateCurrentSpan({ "jobs.attempt_phase": "validation" })
      yield* schedulingLag(before.updatedAt, before.availableAt)
      const prepared = yield* Schema.decodeUnknownEffect(PreparedMetadata)(
        claim.prepared,
        { onExcessProperty: "error" }
      ).pipe(Effect.result)
      if (
        Result.isFailure(prepared) ||
        !policyEquals(prepared.success.policy, before.policy)
      ) {
        return yield* finalize(
          JobFinalizations.Isolate({ code: internalCodes.invalid_claimed_artifact })
        )
      }
      const { catalog, producer, encoded } = prepared.success
      // A store protocol violation must not consume unsupported-version counters.
      if (
        !supported.some(
          (entry) =>
            entry.queue === catalog.queue &&
            entry.name === catalog.name &&
            entry.version === catalog.version
        )
      ) {
        return AttemptResult.Unsupported()
      }
      const handler = find(catalog, claim)
      if (handler === undefined) {
        return AttemptResult.Unsupported()
      }
      if (
        encoded.payloadBytes.byteLength > 65_536 ||
        encoded.semanticProjectionBytes.byteLength > 65_536
      ) {
        return yield* finalize(
          JobFinalizations.Isolate({ code: internalCodes.invalid_claimed_artifact })
        )
      }
      const context = Object.freeze({
        jobId: before.jobId,
        catalog: Object.freeze(catalog),
        producer: Object.freeze(producer),
        nextFinalizationNumber: nextFinalizationNumber(before)
      })
      const copied = {
        formatVersion: encoded.formatVersion,
        payloadBytes: new Uint8Array(encoded.payloadBytes),
        semanticProjectionBytes: new Uint8Array(encoded.semanticProjectionBytes)
      }
      const phase =
        flow === undefined
          ? null
          : yield* flow.phase(ownership).pipe(
              Effect.timeoutOrElse({
                duration: responseBudgetMillis,
                orElse: () => Effect.fail(new FlowPhaseResponseTimeout())
              })
            )
      if ("fanOut" in handler && flow !== undefined && phase === "FanOut") {
        yield* Effect.annotateCurrentSpan({ "jobs.attempt_phase": "decode-and-handler" })
        const planned = yield* Effect.suspend(() => handler.fanOut(copied, context)).pipe(
          observe("execute", "handler"),
          Effect.exit
        )
        if (Exit.isFailure(planned)) {
          const finalization = finalizationFor(planned)
          return finalization === null
            ? AttemptResult.Unknown()
            : yield* finalize(finalization)
        }
        const command = yield* flow.preparePublish(ownership, planned.value)
        yield* Effect.annotateCurrentSpan({
          "jobs.attempt_phase": "finalization",
          "jobs.requested": "PublishPlan"
        })
        const result = yield* commitTransition(
          command.write,
          command.reconcile,
          responseBudgetMillis
        )
        return result._tag === "Applied"
          ? AttemptResult.Published()
          : AttemptResult.Unknown()
      }
      const execute =
        "fanOut" in handler
          ? phase === "Collect" && flow !== undefined
            ? () =>
                handler.collect(
                  copied,
                  context,
                  makeReader((request) => flow.readPage(ownership, request))
                )
            : undefined
          : phase === null
            ? () => handler.execute(copied, context)
            : undefined
      if (execute === undefined) {
        return AttemptResult.Unsupported()
      }
      yield* Effect.annotateCurrentSpan({ "jobs.attempt_phase": "decode-and-handler" })
      const exit = yield* Effect.suspend(execute).pipe(
        observe("execute", "handler"),
        Effect.exit
      )
      const finalization = finalizationFor(exit)
      if (finalization !== null) {
        return yield* finalize(
          finalization,
          Exit.isSuccess(exit) ? (exit.value ?? undefined) : undefined
        )
      }
      return AttemptResult.Unknown()
    }).pipe(
      // Only the timer outside this mapping can send a TimeoutError to the attempt observer.
      Effect.mapError((error) =>
        error instanceof Cause.TimeoutError
          ? new AttemptDependencyTimeout({ cause: error })
          : error
      ),
      Effect.timeout(before.policy.attemptTimeoutMillis)
    )
  }).pipe(observe("attempt", "protocol"), Effect.asVoid, Effect.ignore)

const internalCodes = defineFailureCodes({
  invalid_claimed_artifact: "invalid_claimed_artifact",
  invalid_flow_plan: "invalid_flow_plan",
  invalid_flow_result: "invalid_flow_result"
})
