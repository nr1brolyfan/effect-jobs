import { Schema, Struct } from "effect"
import { FailureCode } from "effect-jobs/JobFailure"
import { JobId } from "effect-jobs/JobId"
import { JobAddress, ProducerIdentity, QueueName } from "effect-jobs/JobIdentity"
import { Counter, JobState } from "effect-jobs/JobLifecycle"
import { EpochMillis, JobPolicy } from "effect-jobs/JobPolicy"
import { JsonValue, JobProblem, JobRepairReason, JobResolutionState, Reason } from "./Repairs.js"
import { SandboxRef } from "./Sandbox.js"
import { RequestId } from "./Scenarios.js"
import * as Storefront from "./Storefront.js"

export type Cursor = typeof Cursor.Type
export const Cursor = Schema.String.pipe(Schema.check(Schema.isMinLength(1), Schema.isMaxLength(1024)))
// Identifier fragments only. Search never inspects payloads or provider messages.
export const IdentifierSearch = Schema.String.pipe(Schema.check(Schema.isPattern(/^[a-zA-Z0-9_-]{1,128}$/u)))
export type JobFilters = typeof JobFilters.Type
export const JobFilters = Schema.Struct({
  state: JobState.pipe(Schema.optional),
  name: JobAddress.fields.name.pipe(Schema.optional),
  search: IdentifierSearch.pipe(Schema.optional),
  order: Storefront.Order.pipe(Schema.optional),
  queue: QueueName.pipe(Schema.optional),
  failure: FailureCode.pipe(Schema.optional),
  updatedFrom: EpochMillis.pipe(Schema.optional),
  updatedBefore: EpochMillis.pipe(Schema.optional),
  resolution: JobResolutionState.pipe(Schema.optional),
  needsAttention: Schema.Literal(true).pipe(Schema.optional)
}).pipe(
  Schema.check(
    Schema.makeFilter(
      (filters) =>
        (filters.search === undefined || filters.order === undefined) &&
        (filters.updatedFrom === undefined ||
          filters.updatedBefore === undefined ||
          filters.updatedFrom < filters.updatedBefore)
    )
  )
)

export const filterKeys = Struct.keys(JobFilters.fields)
export const sameFilters = (left: JobFilters, right: JobFilters) =>
  filterKeys.every((key) => left[key] === right[key])

export type ListJobs = typeof ListJobs.Type
export const ListJobs = Schema.Struct({
  sandbox: SandboxRef,
  filters: JobFilters,
  cursor: Cursor.pipe(Schema.optional),
  limit: Schema.Int.pipe(Schema.check(Schema.isBetween({ minimum: 1, maximum: 50 })))
})
// Explicit allowlist. No payload, ciphertext, fingerprint, lease token, user data or raw errors.
export type JobSummary = typeof JobSummary.Type
export const JobSummary = Schema.Struct({
  jobId: JobId,
  catalog: JobAddress,
  state: JobState,
  availableAt: EpochMillis,
  updatedAt: EpochMillis,
  completedAt: EpochMillis.pipe(Schema.NullOr),
  finalizedAttempts: Counter,
  stalledCount: Counter,
  lifecycleVersion: Counter,
  lastFailureCode: FailureCode.pipe(Schema.NullOr)
}).pipe(
  Schema.check(
    Schema.makeFilter(
      (job) =>
        (job.state === "Completed" || job.state === "Dead" || job.state === "Cancelled") ===
        (job.completedAt !== null)
    )
  )
)
export type JobStats = typeof JobStats.Type
export const JobStats = Schema.Struct({
  total: Counter,
  Pending: Counter,
  RetryScheduled: Counter,
  Active: Counter,
  Completed: Counter,
  Dead: Counter,
  Cancelled: Counter,
  Isolated: Counter
}).pipe(
  Schema.check(
    Schema.makeFilter(
      (stats) =>
        stats.total ===
        stats.Pending +
          stats.RetryScheduled +
          stats.Active +
          stats.Completed +
          stats.Dead +
          stats.Isolated +
          stats.Cancelled
    )
  )
)
export type JobAttentionStats = typeof JobAttentionStats.Type
export const JobAttentionStats = Schema.Struct({
  Open: Counter,
  InProgress: Counter,
  Resolved: Counter,
  needsAttention: Counter
}).pipe(Schema.check(Schema.makeFilter((s) => s.needsAttention === s.Open + s.InProgress)))
// One last code per matching execution (or representative in the problems view).
export type FailureCounts = typeof FailureCounts.Type
export const FailureCounts = Schema.Array(
  Schema.Struct({ code: FailureCode, count: Counter.pipe(Schema.check(Schema.isGreaterThan(0))) })
).pipe(Schema.check(Schema.isMaxLength(50)))
export type JobPage = typeof JobPage.Type
export const JobPage = Schema.Struct({
  sandbox: SandboxRef,
  items: Schema.Array(JobSummary).pipe(Schema.check(Schema.isMaxLength(50))),
  nextCursor: Cursor.pipe(Schema.NullOr),
  // Matching rows before the cursor predicate, from the same scoped SQL snapshot.
  filteredTotal: Counter,
  failureCounts: FailureCounts.pipe(Schema.optional),
  stats: JobStats,
  attentionStats: JobAttentionStats
})
export type JobDetailRequest = typeof JobDetailRequest.Type
export const JobDetailRequest = Schema.Struct({ sandbox: SandboxRef, jobId: JobId })
// Relations belong to the application, never generic jobs storage.
export const ApplicationRelations = Schema.Struct({
  syntheticOrderId: Storefront.Order.pipe(Schema.optional),
  syntheticActor: Storefront.Customer.pipe(Schema.optional),
  syntheticTenant: Storefront.Store.pipe(Schema.optional)
})
export const Observation = Schema.Struct({
  source: Schema.Literals(["mock", "local", "workerd", "hosted"]),
  observedAt: EpochMillis,
  outcome: Schema.Literals(["success", "retry", "dead", "isolated", "unknown"])
})
export type JobRedriveKind = typeof JobRedriveKind.Type
export const JobRedriveKind = Schema.Literals(["Redrive", "CorrectedRedrive"])
export type JobLineage = typeof JobLineage.Type
export const JobLineage = Schema.Struct({
  originalSourceJobId: JobId,
  sourceJobId: JobId.pipe(Schema.NullOr),
  kind: JobRedriveKind
})
export type JobPayloadView = typeof JobPayloadView.Type
export const JobPayloadView = Schema.Union([
  Schema.TaggedStruct("Available", {
    formatVersion: Schema.Literal(1),
    catalog: JobAddress,
    encoded: JsonValue,
    validation: Schema.Literal("Valid"),
    encryption: Schema.Literals(["None", "PrivateDocumentV1", "SyntheticDocumentV1"])
  }),
  Schema.TaggedStruct("Unavailable", {
    reason: Schema.Literals(["not-stored", "invalid-artifact", "unsupported-catalog"])
  })
])
export type JobHistoryItem = typeof JobHistoryItem.Type
export const JobHistoryItem = Schema.Union([
  Schema.TaggedStruct("Snapshot", { job: JobSummary, observedAt: EpochMillis }),
  Schema.TaggedStruct("Operator", {
    requestId: RequestId,
    action: Schema.Literals(["retry-now", "cancel", "redrive", "corrected-redrive"]),
    sourceJobId: JobId,
    resultJobId: JobId,
    observedAt: EpochMillis
  }),
  Schema.TaggedStruct("Resolution", {
    rootJobId: JobId,
    state: JobResolutionState,
    kind: Schema.Literals(["SuccessorCompleted", "OperatorReconciled", "ManualClose", "Reopened"]),
    reason: Reason.pipe(Schema.NullOr),
    observedAt: EpochMillis
  })
])
export type JobHistory = typeof JobHistory.Type
export const JobHistory = Schema.Struct({
  coverage: Schema.Literal("RetainedFacts"),
  attempts: Schema.Null,
  items: Schema.Array(JobHistoryItem).pipe(Schema.check(Schema.isMaxLength(50))),
  nextCursor: Cursor.pipe(Schema.NullOr)
})
export type JobRelatedItem = typeof JobRelatedItem.Type
export const JobRelatedItem = Schema.Struct({
  jobId: JobId,
  state: JobState.pipe(Schema.NullOr),
  kind: JobRedriveKind.pipe(Schema.NullOr),
  sourceAvailable: Schema.Boolean
})
export type JobRelatedPage = typeof JobRelatedPage.Type
export const JobRelatedPage = Schema.Struct({
  items: Schema.Array(JobRelatedItem).pipe(Schema.check(Schema.isMaxLength(50))),
  nextCursor: Cursor.pipe(Schema.NullOr)
})
export type JobDetailPageRequest = typeof JobDetailPageRequest.Type
export const JobDetailPageRequest = Schema.Struct({
  sandbox: SandboxRef,
  jobId: JobId,
  cursor: Cursor.pipe(Schema.optional),
  limit: Schema.Int.pipe(Schema.check(Schema.isBetween({ minimum: 1, maximum: 50 })))
})
export type JobProblemRow = typeof JobProblemRow.Type
export const JobProblemRow = Schema.Struct({
  problem: JobProblem,
  representative: JobSummary.pipe(Schema.NullOr)
})
export type JobProblemPage = typeof JobProblemPage.Type
export const JobProblemPage = Schema.Struct({
  sandbox: SandboxRef,
  items: Schema.Array(JobProblemRow).pipe(Schema.check(Schema.isMaxLength(50))),
  nextCursor: Cursor.pipe(Schema.NullOr),
  filteredTotal: Counter,
  failureCounts: FailureCounts.pipe(Schema.optional),
  stats: JobStats,
  attentionStats: JobAttentionStats
})

const repairEligibility = Schema.Struct({
  enabled: Schema.Boolean,
  reason: JobRepairReason.pipe(Schema.NullOr)
})

export type JobDetail = typeof JobDetail.Type
export const JobDetail = Schema.Struct({
  sandbox: SandboxRef,
  job: JobSummary,
  producer: ProducerIdentity,
  policy: JobPolicy,
  relations: ApplicationRelations,
  observation: Observation.pipe(Schema.optional),
  createdAt: EpochMillis.pipe(Schema.NullOr),
  // Read-time classification only. An absent observation is not a liveness signal.
  leaseObservation: Schema.Struct({
    status: Schema.Literals(["Held", "Expired"]),
    observedAt: EpochMillis
  }).pipe(Schema.NullOr, Schema.optionalKey),
  payload: JobPayloadView,
  result: Schema.TaggedStruct("Unavailable", { reason: Schema.Literal("not-stored") }),
  history: JobHistory,
  provider: Schema.Struct({
    source: Schema.Literals(["synthetic-postgresql", "synthetic-sqlite"]),
    accepted: Schema.Boolean,
    invocations: Counter,
    observedAt: Schema.Null
  }).pipe(Schema.NullOr),
  lineage: JobLineage.pipe(Schema.NullOr),
  problem: JobProblem.pipe(Schema.NullOr),
  related: JobRelatedPage,
  eligibility: Schema.Struct({
    redrive: repairEligibility,
    correctedRedrive: repairEligibility
  })
})
