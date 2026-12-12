import { Data } from "effect"
import type { Effect, Semaphore } from "effect"
import type { JobPolicyIncompatible } from "../../JobContract.js"
import type { QueueRun } from "./QueueRun.js"

/** Explicit per-worker wiring; not exported as a package subpath. */
export const WorkerCapability: unique symbol = Symbol("effect-jobs/worker/capability")

export class JobWorkerUnavailable extends Data.TaggedError("JobWorkerUnavailable")<{}> {}
export class RecoveryUnavailable extends Data.TaggedError("RecoveryUnavailable")<{
  readonly recovered: number
  readonly commitKnowledge?: "Unknown" | "NotCommitted"
}> {}
/** Experimental store stopped before writing a lease. Never reconcile this as a lost commit. */
export class ClaimContended extends Data.TaggedError("ClaimContended")<{}> {}
export class JobWorkerNotReady extends Data.TaggedError("JobWorkerNotReady")<{}> {}
export class JobWorkerConfigurationError extends Data.TaggedError(
  "JobWorkerConfigurationError"
)<{
  readonly field:
    | "catalog"
    | "operationResponseBudgetMillis"
    | "consumer"
    | "idlePoll"
    | "queues"
    | "drain"
    | "polling"
}> {}

export type DispatchResult = Data.TaggedEnum<{
  Empty: {}
  Contended: {}
  Unresolved: {}
  Started: {
    readonly execution: Effect.Effect<void>
    readonly release: Effect.Effect<void>
  }
}>
export const DispatchResult = Data.taggedEnum<DispatchResult>()

export interface RuntimeCapability {
  readonly concurrency: (queue: string) => number | undefined
  readonly ready: (queue: string) => Effect.Effect<void, JobWorkerNotReady>
  readonly permits: (consumer: {
    readonly queue: Pick<QueueRun["queue"], "name">
    readonly localConcurrency: QueueRun["localConcurrency"]
  }) => Effect.Effect<Semaphore.Semaphore, JobWorkerConfigurationError>
  readonly claim: (
    queue: string
  ) => Effect.Effect<DispatchResult, JobWorkerUnavailable | JobPolicyIncompatible>
  readonly recover: (
    queue: string,
    limit: number
  ) => Effect.Effect<number, RecoveryUnavailable>
}
