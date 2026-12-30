import { Effect, Metric, Schema } from "effect"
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
  next: Model.Count.pipe(Schema.NullOr),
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
  const contracts = supported && new Set(supported.map(Model.identity))
  const missing = new Map<string, Model.Reference>()
  const page = samples.slice(0, limit)
  let unsupported = 0
  let depth = 0
  let due = 0
  let oldestPendingMillis = 0
  let pausedQueuesDepth = 0
  let leased = 0
  let expiredLeases = 0
  let elapsedDeadlines = 0
  let waitingForChildren = 0
  let pausedRuns = 0
  let workflowDeliveries = 0

  for (const row of page) {
    if (row.signal !== null) {
      workflowDeliveries++
      continue
    }

    if (contracts && !contracts.has(Model.identity(row))) {
      unsupported++
      missing.set(Model.identity(row), { name: row.name, version: row.version })
    }

    if (row.deadline !== null && row.deadline <= observedAt) {
      elapsedDeadlines++
    }

    if (row.leaseUntil !== null) {
      leased++

      if (row.leaseUntil <= observedAt) {
        expiredLeases++
      }
    }

    if (row.state === "WaitingForChildren") {
      waitingForChildren++
    }

    if (row.state === "Paused") {
      pausedRuns++
    }

    if (Model.ready(row.state)) {
      depth++

      if (row.pausedQueue !== null) {
        pausedQueuesDepth++
      }

      if (row.availableAt <= observedAt && (row.deadline === null || row.deadline > observedAt)) {
        due++
        oldestPendingMillis = Math.max(oldestPendingMillis, observedAt - row.availableAt)
      }
    }
  }

  return {
    observedAt,
    inspected: page.length,
    next: samples.length > limit ? (page.at(-1)?.sequence ?? null) : null,
    depth,
    due,
    oldestPendingMillis,
    pausedQueuesDepth,
    pausedRuns,
    leased,
    expiredLeases,
    elapsedDeadlines,
    waitingForChildren,
    workflowDeliveries,
    unsupported: contracts ? unsupported : null,
    missing: Array.from(missing.values())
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
      Metric.update(saturated, report.next === null ? 0 : 1),
      Metric.update(observed, report.observedAt)
    ],
    { discard: true }
  ).pipe(Telemetry.record, Effect.uninterruptible)
