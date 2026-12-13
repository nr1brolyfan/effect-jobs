/** Configured portable execution storage. Construction starts no database work. */
import { Cause, Context, Data, Effect, Layer, Schema, type Duration } from "effect"
import { commitEvidence } from "./internal/CommitKnowledge.js"
import * as Invocation from "./internal/Invocation.js"
import { durationMillis } from "./internal/policy/Retry.js"
import { JobPolicyIncompatible } from "./JobContract.js"
import { EpochMillis } from "./JobPolicy.js"
import { JobOwnershipLost, JobStoreProtocolError } from "./JobStore.js"
import type { JobStoreService } from "./JobStore.js"

/** Invalid storage configuration; no provider or payload values are retained. */
export class JobStorageConfigurationError extends Data.TaggedError("JobStorageConfigurationError")<{
  readonly field: "operationResponseBudget"
}> {}

/** Safe infrastructure failure. Does not prove that a dispatched write rolled back. */
export class JobStorageUnavailable extends Data.TaggedError("JobStorageUnavailable")<{
  readonly commitKnowledge?: "Unknown" | "NotCommitted"
}> {
  constructor(details: { readonly commitKnowledge?: "Unknown" | "NotCommitted" } = {}) {
    super(details)
  }
}

/** Adapter input. The qualified store must use this same budget for admission. */
export interface Options<E, R> {
  readonly store: JobStoreService<E, R>
  readonly operationResponseBudget: Duration.Duration
}

/** Captured execution port and its one positive finite response reserve. */
export interface JobStorageService {
  readonly store: JobStoreService<JobStorageUnavailable>
  readonly operationResponseBudgetMillis: number
}

/** Application-selected storage, independent of SQL peers and handler groups. */
export class JobStorage extends Context.Service<JobStorage, JobStorageService>()("effect-jobs/JobStorage") {}

const protocolError = (error: unknown) =>
  error instanceof JobStoreProtocolError ? error : new JobStorageUnavailable(commitEvidence(error))

const ownershipError = (error: unknown) => (error instanceof JobOwnershipLost ? error : protocolError(error))

const admissionError = (error: unknown) =>
  error instanceof JobPolicyIncompatible ? error : protocolError(error)

/**
 * Captures provider requirements once and snapshots the budget. Typed provider
 * failures cross a safe infrastructure boundary; library protocol/admission errors,
 * defects, interruptions and explicit Unknown results retain their semantics.
 * Own the source's lifetime outside this service; no borrowing, readiness, DDL,
 * polling, cleanup or pool shutdown occurs here. This is not an atomicity proof.
 */
export const make = <E, R>(options: Options<E, R>) =>
  Effect.gen(function* () {
    const budget = durationMillis(options.operationResponseBudget)

    if (!Schema.is(EpochMillis)(budget)) {
      return yield* new JobStorageConfigurationError({
        field: "operationResponseBudget"
      })
    }

    const source = options.store
    const invoke = yield* Invocation.capture<R>("caller")

    const store = Object.freeze<JobStoreService<JobStorageUnavailable>>({
      claim: (request) =>
        invoke(() => source.claim(request)).pipe(
          Effect.catchCause((cause) => Effect.failCause(Cause.map(cause, admissionError)))
        ),
      reconcileClaim: (token) =>
        invoke(() => source.reconcileClaim(token)).pipe(
          Effect.catchCause((cause) => Effect.failCause(Cause.map(cause, protocolError)))
        ),
      release: (owner, phase) =>
        invoke(() => source.release(owner, phase)).pipe(
          Effect.catchCause((cause) => Effect.failCause(Cause.map(cause, ownershipError)))
        ),
      finalize: (request) =>
        invoke(() => source.finalize(request)).pipe(
          Effect.catchCause((cause) => Effect.failCause(Cause.map(cause, ownershipError)))
        ),
      reconcileFinalization: (request) =>
        invoke(() => source.reconcileFinalization(request)).pipe(
          Effect.catchCause((cause) => Effect.failCause(Cause.map(cause, protocolError)))
        ),
      recoverExpired: (queue, limit) =>
        invoke(() => source.recoverExpired(queue, limit)).pipe(
          Effect.catchCause((cause) => Effect.failCause(Cause.map(cause, protocolError)))
        )
    })

    return Object.freeze(JobStorage.of({ store, operationResponseBudgetMillis: budget }))
  })

/** Provides captured storage; source requirements remain visible on the Layer. */
export const layer = <E, R>(options: Options<E, R>) => Layer.effect(JobStorage, make(options))
