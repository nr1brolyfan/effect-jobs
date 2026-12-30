import * as Array from "effect/Array"
import * as Effect from "effect/Effect"
import * as Metric from "effect/Metric"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as Model from "./Model.js"
import { Name } from "./Policy.js"
import * as Telemetry from "./Telemetry.js"
import { Timestamp } from "./Time.js"

export type DiagnosticOptions = typeof DiagnosticOptions.Type
export const DiagnosticOptions = Schema.Struct({
  queue: Name.pipe(Schema.optionalKey),
  supported: Schema.Array(Model.Reference).pipe(Schema.optionalKey),
  limit: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 500 })).pipe(Schema.optionalKey),
  after: Model.Count.pipe(Schema.optionalKey),
  publish: Schema.Boolean.pipe(Schema.optionalKey)
}).check(Schema.makeFilter((value) => !value.publish || (value.queue === undefined && !value.after)))

/** Storage projection deliberately excludes the details, input and workflow token. */
export type Sample = typeof Sample.Type
export const Sample = Schema.Struct({
  ...Model.Reference.fields,
  sequence: Model.Count.check(Schema.isGreaterThan(0)),
  state: Model.State,
  availableAt: Timestamp,
  leaseUntil: Timestamp.pipe(Schema.NullOr),
  deadline: Timestamp.pipe(Schema.NullOr),
  pausedQueue: Name.pipe(Schema.NullOr),
  signal: Model.Id.pipe(Schema.NullOr)
}).check(Schema.makeFilter((row) => Model.terminal(row.state) === (row.signal !== null)))

export type Diagnostics = typeof Diagnostics.Type
export const Diagnostics = Schema.Struct({
  observedAt: Timestamp,
  inspected: Model.Count,
  next: Model.NextCursor,
  depth: Model.Count,
  due: Model.Count,
  oldestPendingMillis: Model.Count,
  pausedQueuesDepth: Model.Count,
  pausedRuns: Model.Count,
  leased: Model.Count,
  expiredLeases: Model.Count,
  elapsedDeadlines: Model.Count,
  waitingForChildren: Model.Count,
  workflowDeliveries: Model.Count,
  unsupported: Model.Count.pipe(Schema.NullOr),
  missing: Schema.Array(Model.Reference)
})

export const summarize = (
  observedAt: number,
  samples: ReadonlyArray<Sample>,
  limit: number,
  supported?: ReadonlyArray<Model.Reference>
): Diagnostics => {
  const page = Array.take(samples, limit)
  const runs = Array.filter(page, (row) => Option.isNone(Option.fromNullishOr(row.signal)))
  const ready = Array.filter(runs, (row) => Model.ready(row.state))
  const elapsed = (time: number) => time <= observedAt
  const pastDeadline = (row: Sample) => Option.exists(Option.fromNullishOr(row.deadline), elapsed)
  const due = Array.filter(ready, (row) => elapsed(row.availableAt) && !pastDeadline(row))
  const leases = Array.getSomes(Array.map(runs, (row) => Option.fromNullishOr(row.leaseUntil)))

  const unsupported = Option.map(Option.fromNullishOr(supported), (references) => {
    const contracts = new Set(Array.map(references, Model.identity))

    return Array.filter(runs, (row) => !contracts.has(Model.identity(row)))
  })

  const missing = new Map(
    Array.map(
      Option.getOrElse(unsupported, () => []),
      (row) => [Model.identity(row), { name: row.name, version: row.version }] as const
    )
  )

  const next = Array.last(page).pipe(
    Option.filter(() => samples.length > limit),
    Option.map((row) => row.sequence)
  )

  return {
    observedAt,
    inspected: page.length,
    next: Option.getOrNull(next),
    depth: ready.length,
    due: due.length,
    oldestPendingMillis: Array.reduce(due, 0, (oldest, row) =>
      Math.max(oldest, observedAt - row.availableAt)
    ),
    pausedQueuesDepth: Array.countBy(ready, (row) => Option.isSome(Option.fromNullishOr(row.pausedQueue))),
    pausedRuns: Array.countBy(runs, (row) => row.state === "Paused"),
    leased: leases.length,
    expiredLeases: Array.countBy(leases, elapsed),
    elapsedDeadlines: Array.countBy(runs, pastDeadline),
    waitingForChildren: Array.countBy(runs, (row) => row.state === "WaitingForChildren"),
    workflowDeliveries: page.length - runs.length,
    unsupported: Option.getOrNull(Option.map(unsupported, (rows) => rows.length)),
    missing: Array.fromIterable(missing.values())
  }
}

const depth = Metric.gauge("effect_jobs_queue_depth")
const due = Metric.gauge("effect_jobs_queue_due")
const oldest = Metric.gauge("effect_jobs_oldest_pending_millis", { attributes: { unit: "ms" } })
const expired = Metric.gauge("effect_jobs_expired_leases")
const waiting = Metric.gauge("effect_jobs_waiting_for_children")
const deliveries = Metric.gauge("effect_jobs_workflow_pending")
const saturated = Metric.gauge("effect_jobs_diagnostics_saturated")
const observed = Metric.gauge("effect_jobs_diagnostics_observed_at_millis", { attributes: { unit: "ms" } })

/** One designated reporter per namespace and registry, independent of the worker loop. */
export const publish = (report: Diagnostics) =>
  Effect.all(
    [
      Metric.update(depth, report.depth),
      Metric.update(due, report.due),
      Metric.update(oldest, report.oldestPendingMillis),
      Metric.update(expired, report.expiredLeases),
      Metric.update(waiting, report.waitingForChildren),
      Metric.update(deliveries, report.workflowDeliveries),
      Metric.update(saturated, Number(Option.isSome(Option.fromNullishOr(report.next)))),
      Metric.update(observed, report.observedAt)
    ],
    { discard: true }
  ).pipe(Telemetry.record, Effect.uninterruptible)
