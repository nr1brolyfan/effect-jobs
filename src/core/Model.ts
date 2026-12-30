import * as Data from "effect/Data"
import * as Schema from "effect/Schema"
import * as Policy from "./Policy.ts"
import { type Schedule, Timestamp } from "./Time.ts"

export type ChildResult<S, E> = Data.TaggedEnum<{
  Succeeded: { readonly value: S }
  Failed: { readonly error: E }
  Unavailable: { readonly state: "Failed" | "Defected" | "Cancelled" | "Expired" }
}>
export const ChildResult = <S, E>() => Data.taggedEnum<ChildResult<S, E>>()

export type State = typeof State.Type
export const State = Schema.Literals([
  "Scheduled",
  "Queued",
  "Running",
  "Retrying",
  "WaitingForChildren",
  "PauseRequested",
  "Paused",
  "CancelRequested",
  "Succeeded",
  "Failed",
  "Defected",
  "Cancelled",
  "Expired"
])

export const terminal = (state: State) =>
  state === "Succeeded" ||
  state === "Failed" ||
  state === "Defected" ||
  state === "Cancelled" ||
  state === "Expired"

export const active = (state: State) =>
  state === "Running" || state === "PauseRequested" || state === "CancelRequested"
export const ready = (state: State) => state === "Queued" || state === "Scheduled" || state === "Retrying"

export const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
/** A null cursor marks the end of a stored page or cleanup sweep. */
export const NextCursor = Count.pipe(Schema.NullOr)
export type NextCursor = typeof NextCursor.Type
export const Version = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2_147_483_647 }))
export const Priority = Schema.Int.check(Schema.isInt32())
export const Id = Schema.String.check(Schema.isUUID(4))

export type Progress = typeof Progress.Type
export const Progress = Schema.Struct({
  completed: Count,
  total: Count,
  failed: Count.pipe(Schema.optionalKey)
}).check(Schema.makeFilter((value) => value.completed + (value.failed ?? 0) <= value.total))

export type Reference = typeof Reference.Type
export const Reference = Schema.Struct({ name: Policy.Name, version: Version })

export const identity = (job: Reference) => `${job.name}@${job.version}`

export type Address = typeof Address.Type
export const Address = Schema.Struct({ ...Reference.fields, id: Id })

export type Failure = typeof Failure.Type
export const Failure = Schema.Literals([
  "Domain",
  "Attempts",
  "Timeout",
  "Recovery",
  "InvalidData",
  "Children"
])

export type RetryReason = typeof RetryReason.Type
export const RetryReason = Schema.Literals(["Transient", "Domain"])

export type Status = typeof Status.Type
export const Status = Schema.Struct({
  ...Address.fields,
  _tag: State,
  queue: Policy.Name,
  attempt: Count,
  recoveries: Count,
  retries: Count,
  firstAttemptAt: Timestamp.pipe(Schema.NullOr),
  lastAttemptAt: Timestamp.pipe(Schema.NullOr),
  leaseUntil: Timestamp.pipe(Schema.NullOr),
  cleanupAt: Timestamp.pipe(Schema.NullOr),
  failure: Failure.pipe(Schema.NullOr),
  revision: Count,
  priority: Priority,
  createdAt: Timestamp,
  updatedAt: Timestamp,
  availableAt: Timestamp,
  deadline: Timestamp.pipe(Schema.NullOr),
  parentId: Id.pipe(Schema.NullOr),
  previousId: Id.pipe(Schema.NullOr),
  triggerId: Policy.Key.pipe(Schema.NullOr),
  progress: Progress.pipe(Schema.NullOr)
})

export type Event = typeof Event.Type
export const Event = Schema.Struct({
  ...Address.fields,
  cursor: Count,
  at: Timestamp,
  state: State,
  attempt: Count,
  availableAt: Timestamp,
  retry: RetryReason.pipe(Schema.optionalKey),
  failure: Failure.pipe(Schema.NullOr),
  progress: Progress.pipe(Schema.NullOr),
  action: Schema.Literals([
    "Submitted",
    "Claimed",
    "Progress",
    "Settled",
    "Recovered",
    "Retried",
    "Rescheduled",
    "Paused",
    "Resumed",
    "Cancelled",
    "Expired",
    "Children",
    "Joined"
  ])
})

export type Artifact = typeof Artifact.Type
export const Artifact = Schema.Struct({
  json: Schema.String.check(Schema.isMaxLength(65_536)),
  projection: Schema.String.check(Schema.isMaxLength(65_536))
})

export type Submission = typeof Submission.Type
export const Submission = Schema.Struct({
  ...Reference.fields,
  input: Artifact,
  key: Policy.Key.pipe(Schema.NullOr),
  metadata: Schema.JsonObject,
  priority: Priority,
  availableAt: Timestamp,
  deadline: Timestamp.pipe(Schema.NullOr),
  queue: Policy.Name,
  signal: Schema.String.pipe(Schema.NullOr)
})

export type FailurePolicy = typeof FailurePolicy.Type
export const FailurePolicy = Schema.Literals(["wait-all", "fail-fast", "collect"])
export type Family = typeof Family.Type
export const Family = Schema.Struct({
  total: Count,
  concurrency: Policy.Limit,
  failure: FailurePolicy,
  completed: Count,
  failed: Count,
  stopping: Schema.Literals(["Cancelled", "Expired", "Failed"]).pipe(Schema.NullOr)
})

/** An independent terminal receipt can survive deletion of the execution record. */
export type Receipt = typeof Receipt.Type
export const Receipt = Schema.Struct({
  ...Address.fields,
  state: State,
  failure: Failure.pipe(Schema.NullOr),
  result: Schema.String.check(Schema.isMaxLength(65_536)).pipe(Schema.NullOr)
}).check(
  Schema.makeFilter(
    (value) =>
      terminal(value.state) &&
      (value.state === "Failed") === (value.failure !== null) &&
      (value.result !== null) === (value.state === "Succeeded" || value.failure === "Domain")
  )
)

export type Details = typeof Details.Type
export const Details = Schema.Struct({
  format: Schema.Literal(1),
  attempt: Count,
  retries: Count,
  recoveries: Count,
  generation: Count,
  worker: Schema.String.pipe(Schema.NullOr),
  firstAttemptAt: Timestamp.pipe(Schema.NullOr),
  lastAttemptAt: Timestamp.pipe(Schema.NullOr),
  execution: Policy.Execution.pipe(Schema.NullOr),
  progress: Progress.pipe(Schema.NullOr),
  metadata: Schema.JsonObject,
  previousId: Id.pipe(Schema.NullOr),
  serialTrigger: Schema.Boolean,
  family: Family.pipe(Schema.NullOr),
  pausedFrom: State.pipe(Schema.NullOr),
  result: Schema.String.pipe(Schema.NullOr),
  failure: Failure.pipe(Schema.NullOr),
  signal: Schema.String.pipe(Schema.NullOr)
})

/** Storage-only data. Query indexes have their own columns; details are a versioned document. */
export type Row = typeof Row.Type
export const Row = Schema.Struct({
  ...Address.fields,
  key: Schema.String.pipe(Schema.NullOr),
  queue: Policy.Name,
  state: State,
  priority: Priority,
  createdAt: Timestamp,
  updatedAt: Timestamp,
  availableAt: Timestamp,
  deadline: Timestamp.pipe(Schema.NullOr),
  leaseUntil: Timestamp.pipe(Schema.NullOr),
  routed: Schema.Boolean,
  fifoKey: Schema.String.pipe(Schema.NullOr),
  cleanupAt: Timestamp.pipe(Schema.NullOr),
  parentId: Id.pipe(Schema.NullOr),
  position: Count.pipe(Schema.NullOr),
  triggerId: Policy.Key.pipe(Schema.NullOr),
  revision: Count,
  details: Schema.fromJsonString(Details)
}).check(
  Schema.makeFilter(
    (row) =>
      (active(row.state) && row.details.family === null) === (row.leaseUntil !== null) &&
      (row.leaseUntil !== null) === (row.details.worker !== null) &&
      row.routed === (row.details.execution !== null) &&
      (row.parentId === null) === (row.position === null) &&
      (row.state !== "WaitingForChildren" || row.details.family !== null) &&
      (row.state !== "Succeeded" || row.details.result !== null)
  )
)

export const status = (row: Row): Status => ({
  id: row.id,
  name: row.name,
  version: row.version,
  _tag: row.state,
  queue: row.queue,
  attempt: row.details.attempt,
  recoveries: row.details.recoveries,
  retries: row.details.retries,
  firstAttemptAt: row.details.firstAttemptAt,
  lastAttemptAt: row.details.lastAttemptAt,
  leaseUntil: row.leaseUntil,
  cleanupAt: row.cleanupAt,
  failure: row.details.failure,
  revision: row.revision,
  priority: row.priority,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
  availableAt: row.availableAt,
  deadline: row.deadline,
  parentId: row.parentId,
  previousId: row.details.previousId,
  triggerId: row.triggerId,
  progress: row.details.progress
})

export const receipt = (row: Row): Receipt => ({
  id: row.id,
  name: row.name,
  version: row.version,
  state: row.state,
  failure: row.details.failure,
  result: row.details.result
})

export interface Claim extends Address {
  readonly parentId: Row["parentId"]
  readonly worker: string
  readonly generation: number
  readonly attempt: number
  readonly retryAttempt: number
  readonly firstAttemptAt: number
  readonly lastAttemptAt: number
  readonly deadline: Row["deadline"]
  readonly execution: Policy.Execution
  readonly metadata: Schema.JsonObject
  readonly input: Artifact
}

export interface Plan {
  readonly inputs: ReadonlyArray<Submission>
  readonly concurrency: number
  readonly failure: FailurePolicy
}

export type Settlement = Data.TaggedEnum<{
  Success: { readonly result: string }
  Failure: { readonly failure: Failure; readonly result: Receipt["result"] }
  Retry: { readonly delay: number; readonly reason: RetryReason }
  Defect: {}
  Stopped: {}
  Children: { readonly plan: Plan }
  Expired: {}
}>
export const Settlement = Data.taggedEnum<Settlement>()

/** Only domain failures carry an encoded result in the storage protocol. */
export const failureWithoutResult = (failure: Exclude<Failure, "Domain">) =>
  // oxlint-disable-next-line effect-jobs/no-domain-null -- Storage encodes the missing failure artifact as SQL NULL.
  Settlement.Failure({ failure, result: null })

export type Command = Data.TaggedEnum<{
  Pause: {}
  Resume: {}
  Cancel: {}
  Reschedule: { readonly schedule: Schedule }
  Retry: { readonly failedChildren: boolean }
}>
export const Command = Data.taggedEnum<Command>()

export type Filter = typeof Filter.Type
export const Filter = Schema.Struct({
  id: Id.pipe(Schema.optionalKey),
  job: Reference.pipe(Schema.optionalKey),
  queue: Policy.Name.pipe(Schema.optionalKey),
  status: State.pipe(Schema.optionalKey),
  parentId: Id.pipe(Schema.optionalKey),
  triggerId: Policy.Key.pipe(Schema.optionalKey)
})
