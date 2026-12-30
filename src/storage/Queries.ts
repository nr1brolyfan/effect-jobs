import * as Array from "effect/Array"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import type { Sample } from "../core/Diagnostics.js"
import { StorageError } from "../core/Errors.js"
import * as Model from "../core/Model.js"
import type * as Operation from "../core/Operation.js"
import type * as Schedule from "../core/Schedule.js"
import type { Cursor, Notification } from "../core/Store.js"
import { Timestamp } from "../core/Time.js"

export type Query<A> = Effect.Effect<A, StorageError>
export type Jobs = ReadonlyArray<Model.Reference>
export type Lock = "update" | "skip"

/** All scans are namespace-local and bounded. The adapter applies the limit after filtering. */
export interface Search extends Model.Filter {
  readonly key?: string
  readonly jobs?: Jobs
  readonly unfinished?: boolean
  readonly after?: number
  readonly unrouted?: boolean
  readonly due?: number
  readonly cursor?: Cursor
  readonly recover?: number
  readonly purge?: number
  readonly lock?: Lock
  readonly limit: number
}

export type Entry = typeof Entry.Type
export const Entry = Schema.Struct({
  sequence: Model.Count.check(Schema.isGreaterThan(0)),
  row: Model.Row,
  input: Model.Artifact
})

/** Retention never needs to materialize child inputs or result documents. */
export type Member = typeof Member.Type
export const Member = Schema.Struct({
  id: Model.Id,
  position: Model.Count,
  state: Model.State,
  cleanupAt: Timestamp.pipe(Schema.NullOr)
})

export type Meter = typeof Meter.Type
export const Meter = Schema.Struct({
  id: Schema.String,
  algorithm: Schema.Literals(["concurrency", "fixed-window", "token-bucket"]),
  used: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  last: Timestamp,
  staleAt: Timestamp.pipe(Schema.NullOr)
})

export interface Service {
  /** Check only the retained identity; payload and mutable execution data are irrelevant. */
  readonly exists: (address: Model.Address) => Query<boolean>
  readonly sample: (after: number, limit: number, queue?: string) => Query<ReadonlyArray<Sample>>
  readonly find: (search: Search) => Query<ReadonlyArray<Entry>>
  /** Recheck queue, family, trigger and FIFO gates in one snapshot under the claim locks. */
  readonly canClaim: (id: string, jobs: Jobs) => Query<boolean>
  /** A collision leaves the transaction usable for an exact, locked deduplication check. */
  readonly insert: (row: Model.Row, input: Model.Artifact) => Query<boolean>
  readonly update: (previous: Model.Row, row: Model.Row, fence: boolean) => Query<boolean>
  readonly members: (parentId: string) => Query<ReadonlyArray<Member>>
  readonly remove: (row: Model.Row) => Query<boolean>
  readonly append: (event: Model.Event) => Query<void>
  readonly events: (id: string, after: number, limit: number) => Query<ReadonlyArray<Model.Event>>
  readonly pause: (queue: string, paused: boolean) => Query<void>
  readonly isPaused: (queue: string) => Query<boolean>
  readonly reserve: (request: Operation.Request) => Query<boolean>
  readonly record: (receipt: Operation.Receipt) => Query<boolean>
  readonly receipt: (key: string) => Query<Operation.Receipt | undefined>
  readonly history: (
    target: string | undefined,
    after: number,
    limit: number
  ) => Query<ReadonlyArray<{ readonly sequence: number; readonly body: Operation.Receipt }>>
  readonly meter: (initial: Meter) => Query<Meter>
  readonly saveMeter: (meter: Meter) => Query<void>
  readonly pruneMeters: (now: number, limit: number) => Query<void>
  readonly trigger: (id: string) => Query<Schedule.Record | undefined>
  readonly retainedCount: (id: string, job: Model.Reference) => Query<number>
  readonly saveTrigger: (record: Schedule.Record, insert: boolean) => Query<boolean>
  readonly deleteTrigger: (id: string) => Query<void>
  readonly dueTriggers: (jobs: Jobs, now: number, limit: number) => Query<ReadonlyArray<Schedule.Record>>
  readonly wakeUp: (jobs: Jobs) => Query<number | null>
  readonly notify: (notification: Notification) => Query<void>
  readonly notifications: (limit: number, after?: string) => Query<ReadonlyArray<Notification>>
  readonly acknowledge: (notification: Notification) => Query<void>
}

export const corrupt = () =>
  new StorageError({ operation: "decode", outcome: "NotCommitted", reason: "InvalidData" })
export const writeError = () =>
  new StorageError({ operation: "write", outcome: "NotCommitted", reason: "Other" })

/** Read the calling fiber's clock at the decision point, including after lock waits. */
export const now = Clock.currentTimeMillis.pipe(Effect.filterOrFail(Schema.is(Timestamp), corrupt))

export const order = (a: Cursor, b: Cursor) =>
  b.row.priority - a.row.priority || a.row.availableAt - b.row.availableAt || a.sequence - b.sequence

export const matches = (entry: Entry, search: Search) => {
  const { row, sequence } = entry

  return (
    (search.id === undefined || row.id === search.id) &&
    (search.job === undefined || Model.identity(search.job) === Model.identity(row)) &&
    (search.jobs === undefined ||
      Array.some(search.jobs, (job) => Model.identity(job) === Model.identity(row))) &&
    (search.status === undefined || row.state === search.status) &&
    (search.queue === undefined || row.queue === search.queue) &&
    (search.parentId === undefined || row.parentId === search.parentId) &&
    (search.triggerId === undefined || row.triggerId === search.triggerId) &&
    (search.key === undefined || row.key === search.key) &&
    (search.after === undefined || sequence > search.after) &&
    (!search.unfinished || !Model.terminal(row.state)) &&
    (!search.unrouted || (!row.routed && !Model.terminal(row.state))) &&
    (search.cursor === undefined || order(entry, search.cursor) > 0) &&
    (search.due === undefined ||
      (row.routed &&
        Model.ready(row.state) &&
        row.availableAt <= search.due &&
        (row.deadline === null || row.deadline > search.due))) &&
    (search.recover === undefined ||
      (!Model.terminal(row.state) &&
        !row.details.family?.stopping &&
        ((row.leaseUntil !== null && row.leaseUntil <= search.recover) ||
          (row.deadline !== null && row.deadline <= search.recover)))) &&
    (search.purge === undefined ||
      (row.parentId === null &&
        Model.terminal(row.state) &&
        row.cleanupAt !== null &&
        row.cleanupAt <= search.purge))
  )
}
