/** Captured handler port shared by group binding and the durable engine. */
import type { Effect } from "effect"
import type {
  EncodedJobPayload,
  HandlerContext,
  JobPayloadCodecError
} from "../../JobContract.js"
import type { JobFailure } from "../../JobFailure.js"
import type { JobAddress } from "../../JobIdentity.js"
import type { JobOwnership } from "../../JobLifecycle.js"
import type {
  ClaimedJob,
  FinalizationReconciliation,
  FinalizationRequest,
  FinalizationResult
} from "../../JobStore.js"
import type { InvalidFlowPlan, PreparedChild } from "../flow/Plan.js"
import type {
  FlowResultReadError,
  RawPage,
  RawRequest,
  ResultsReader
} from "../flow/Results.js"

export interface JobHandler {
  readonly catalog: JobAddress
  readonly execute: (
    encoded: EncodedJobPayload,
    context: HandlerContext
  ) => Effect.Effect<void | EncodedJobPayload, JobFailure | JobPayloadCodecError>
}

export interface FlowHandler {
  readonly catalog: JobAddress
  readonly fanOut: (
    encoded: EncodedJobPayload,
    context: HandlerContext
  ) => Effect.Effect<
    ReadonlyArray<PreparedChild>,
    JobFailure | JobPayloadCodecError | InvalidFlowPlan
  >
  readonly collect: (
    encoded: EncodedJobPayload,
    context: HandlerContext,
    results: ResultsReader
  ) => Effect.Effect<void, JobFailure | JobPayloadCodecError | FlowResultReadError>
}

export interface FlowRuntime<E> {
  readonly phase: (
    ownership: JobOwnership
  ) => Effect.Effect<"FanOut" | "Collect" | null, E>
  readonly preparePublish: (
    ownership: JobOwnership,
    plan: ReadonlyArray<PreparedChild>
  ) => Effect.Effect<
    {
      readonly write: Effect.Effect<FinalizationResult, E>
      readonly reconcile: Effect.Effect<FinalizationReconciliation, E>
    },
    E
  >
  readonly readPage: (
    ownership: JobOwnership,
    request: RawRequest
  ) => Effect.Effect<RawPage, FlowResultReadError>
  readonly finalizeResult: (
    request: FinalizationRequest,
    result: EncodedJobPayload
  ) => Effect.Effect<FinalizationResult, E>
  readonly reconcileResult: (
    request: FinalizationRequest,
    result: EncodedJobPayload
  ) => Effect.Effect<FinalizationReconciliation, E>
}

export const addressKey = (address: JobAddress) =>
  `${address.queue}\u0000${address.name}\u0000${address.version}`

/** Immutable group lookup in production; protocol fixtures may install handlers. */
export interface HandlerLookup {
  readonly immutable?: true
  readonly find: (catalog: JobAddress) => JobHandler | FlowHandler | undefined
  /** Optional dispatch lookup for stores that return a persisted route with the claim. */
  readonly findClaim?: (
    catalog: JobAddress,
    claim: ClaimedJob
  ) => JobHandler | FlowHandler | undefined
}
