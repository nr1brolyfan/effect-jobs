import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import type { CleanupOptions, CleanupReport } from "./Cleanup.ts"
import type { DiagnosticOptions, Diagnostics } from "./Diagnostics.ts"
import type {
  AccessError,
  ChangeError,
  Conflict,
  ExecutionError,
  Invalid,
  StorageError,
  SubmitError,
  TransactionRequired
} from "./Errors.ts"
import type * as Model from "./Model.ts"
import type * as Operation from "./Operation.ts"
import type * as Schedule from "./Schedule.ts"
import type { Timestamp } from "./Time.ts"

export const Mode = Schema.Literals(["joined", "standalone"])
export type Mode = typeof Mode.Type
export type OperationError = StorageError | TransactionRequired
export interface SubmissionResult {
  readonly id: string
  readonly submission: "Inserted" | "Existing"
}
export type ClaimPhase = "preparing" | "running"

/** Covers the entire producer effect, including instrumentation before storage entry. */
export const Rollback = Context.Reference<Effect.Effect<void>>("effect-jobs/Store/Rollback", {
  defaultValue: () => Effect.void
})
/** Runs with the scheduler snapshot inside the same short storage transaction. */
export type ScheduleWake = (at: Observation["nextWakeUp"]) => Effect.Effect<void, StorageError>
export interface Observation {
  readonly nextWakeUp: Schema.OptionFromNullOr<typeof Timestamp>["Encoded"]
  readonly observedAt: number
}
export type Page<A> = { readonly items: ReadonlyArray<A>; readonly next: Model.NextCursor }

export interface Ticket {
  /** Contracts visible to the worker that selected this row. */
  readonly jobs: ReadonlyArray<Model.Reference>
  readonly row: Model.Row
  readonly input: Model.Artifact
  readonly sequence: number
}

export interface Cursor {
  readonly row: Pick<Model.Row, "priority" | "availableAt">
  readonly sequence: number
}

export interface ClaimRequest {
  readonly ticket: Ticket
  readonly worker: string
  readonly lease: number
}

export interface Notification {
  readonly id: string
  readonly token: string
  readonly state: Model.State
}

export interface Delivery {
  readonly notification: Notification
  readonly receipt: Model.Receipt
}

/** Storage contract. All transitions are atomic. Handler code is never passed to a transaction. */
export interface Service {
  readonly defaultMode: Mode
  /** A prepare observer requires ownership of COMMIT and runs after the rollback-only guard. */
  readonly transaction: <A, E, R>(
    body: Effect.Effect<A, E, R>,
    prepared?: (value: A) => Effect.Effect<void>
  ) => Effect.Effect<A, E | OperationError, R>
  readonly submit: <R>(
    mode: Mode,
    prepare: (now: number) => Effect.Effect<Model.Submission, Invalid, R>
  ) => Effect.Effect<SubmissionResult, SubmitError, R>
  readonly read: (address: Model.Address | string) => Effect.Effect<Model.Row, AccessError>
  readonly exists: (address: Model.Address) => Effect.Effect<boolean, OperationError>
  readonly events: (
    address: Model.Address,
    after: number
  ) => Effect.Effect<ReadonlyArray<Model.Event>, AccessError>
  readonly list: (filter: Model.Filter, after: number) => Effect.Effect<Page<Model.Status>, StorageError>
  readonly change: (
    address: Model.Address,
    command: Model.Command
  ) => Effect.Effect<Model.Status, ChangeError>
  readonly operate: (
    request: Operation.Request
  ) => Effect.Effect<Operation.Receipt, OperationError | Conflict>
  readonly receipt: (key: string) => Effect.Effect<Operation.Receipt | undefined, OperationError>
  readonly history: (
    target: string | undefined,
    after: number
  ) => Effect.Effect<Page<Operation.Receipt>, OperationError>
  readonly isPaused: (queue: string) => Effect.Effect<boolean, OperationError>
  readonly diagnostics: (options: DiagnosticOptions) => Effect.Effect<Diagnostics, OperationError>
  readonly pendingRoutes: (
    jobs: ReadonlyArray<Model.Reference>,
    limit: number,
    after?: number
  ) => Effect.Effect<ReadonlyArray<Ticket>, OperationError>
  readonly route: (
    ticket: Ticket,
    execution: Model.Details["execution"]
  ) => Effect.Effect<void, OperationError>
  readonly candidates: (
    jobs: ReadonlyArray<Model.Reference>,
    limit: number,
    after?: Cursor
  ) => Effect.Effect<ReadonlyArray<Ticket>, OperationError>
  readonly claim: (request: ClaimRequest) => Effect.Effect<Model.Claim | undefined, OperationError>
  readonly renew: (
    claim: Model.Claim,
    lease: number,
    phase?: ClaimPhase
  ) => Effect.Effect<Model.State, ExecutionError>
  readonly progress: (
    claim: Model.Claim,
    progress: Model.Progress
  ) => Effect.Effect<void, ExecutionError | Invalid>
  readonly check: (claim: Model.Claim, phase?: ClaimPhase) => Effect.Effect<Model.State, ExecutionError>
  readonly settle: (
    claim: Model.Claim,
    settlement: Model.Settlement
  ) => Effect.Effect<Model.Status, ExecutionError>
  readonly recover: (
    jobs: ReadonlyArray<Model.Reference>,
    limit: number
  ) => Effect.Effect<number, OperationError>
  readonly nextWakeUp: (
    jobs: ReadonlyArray<Model.Reference>,
    schedule?: ScheduleWake
  ) => Effect.Effect<Observation, OperationError>
  readonly cleanup: (options: CleanupOptions) => Effect.Effect<CleanupReport, OperationError>
  /** Install one worker's static schedules together, preserving identical definitions. */
  readonly installTriggers: (
    definitions: ReadonlyArray<Schedule.Definition>
  ) => Effect.Effect<void, OperationError | Invalid>
  readonly upsertTrigger: (
    definition: Schedule.Definition,
    replace: boolean
  ) => Effect.Effect<void, OperationError | Invalid>
  readonly trigger: (
    id: string,
    action: "pause" | "resume" | "remove" | "nextRun"
  ) => Effect.Effect<Observation["nextWakeUp"], AccessError>
  readonly tick: (
    jobs: ReadonlyArray<Model.Reference>,
    limit: number
  ) => Effect.Effect<number, OperationError>
  readonly notifications: (
    limit: number,
    after?: string
  ) => Effect.Effect<ReadonlyArray<Notification>, OperationError>
  readonly delivery: (id: string) => Effect.Effect<Delivery | undefined, OperationError>
  readonly acknowledge: (notification: Notification) => Effect.Effect<void, OperationError>
  readonly release: (
    address: Model.Address,
    token: string,
    receipt: Schema.OptionFromNullOr<typeof Model.Receipt>["Encoded"]
  ) => Effect.Effect<void, OperationError>
}

export class Store extends Context.Service<Store, Service>()("effect-jobs/Store") {}
