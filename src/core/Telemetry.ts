import { Cause, Clock, Effect, Exit, Metric, References, Tracer } from "effect"
import { LeaseLost, StorageError } from "./Errors.js"
import type * as Model from "./Model.js"

type Operation =
  | "Jobs.submit"
  | "Jobs.transaction"
  | "Jobs.claim"
  | "Jobs.route"
  | "Jobs.execute"
  | "Jobs.settle"
  | "Jobs.recover"
  | "Jobs.drain"
  | "Jobs.inspect"
  | "Jobs.diagnostics"
  | "Jobs.cleanup"
  | "Jobs.operate"
  | "Jobs.trigger.upsert"
  | "Jobs.Alchemy.durableObject"
  | "Jobs.Alchemy.coordinator"
  | "WorkflowJob.execute"
  | "WorkflowJob.dispatch"
  | "WorkflowJob.redeliver"

const operations = Metric.counter("effect_jobs_operation_total", { incremental: true })

const duration = Metric.histogram("effect_jobs_operation_duration_millis", {
  boundaries: [1, 10, 100, 1_000, 10_000, 60_000, 300_000],
  attributes: { unit: "ms" }
})

const inFlight = Metric.counter("effect_jobs_execution_in_flight", { incremental: false })
const outcomes = Metric.counter("effect_jobs_settlements_total", { incremental: true })
const blocked = Metric.counter("effect_jobs_allocation_blocked_total", { incremental: true })

const latency = Metric.histogram("effect_jobs_queue_latency_millis", {
  boundaries: [1, 10, 100, 1_000, 10_000, 60_000, 300_000],
  attributes: { unit: "ms" }
})

const wait = Metric.histogram("effect_jobs_slot_wait_millis", {
  boundaries: [1, 10, 100, 1_000, 10_000, 60_000],
  attributes: { unit: "ms" }
})

/** Strip request-specific labels only while updating library metrics. */
export const record = Effect.provideService(Metric.CurrentMetricAttributes, {})
export const recoveries = Metric.counter("effect_jobs_recoveries_total", { incremental: true })
export const occurrences = Metric.counter("effect_jobs_trigger_occurrences_total", { incremental: true })
export const removed = Metric.counter("effect_jobs_cleanup_roots_total", { incremental: true })
export const claims = Metric.counter("effect_jobs_claims_total", { incremental: true })
export const lost = Metric.counter("effect_jobs_lease_lost_total", { incremental: true })

export const denied = (algorithm: "concurrency" | "fixed-window" | "token-bucket") =>
  Metric.update(Metric.withAttributes(blocked, { algorithm }), 1).pipe(record)

export const admitted = (availableAt: number, claimedAt: number) =>
  Metric.update(latency, Math.max(0, claimedAt - availableAt)).pipe(record)

export const acquired = (since: bigint) =>
  Clock.monotonicTimeNanos.pipe(
    Effect.flatMap((now) => Metric.update(wait, Math.max(0, Number(now - since) / 1e6))),
    record
  )

export const settled = (status: Model.Status, retry: Model.RetryReason | undefined) =>
  Metric.update(
    Metric.withAttributes(outcomes, {
      state: status._tag,
      failure: status.failure ?? "none",
      retry: retry ?? "none"
    }),
    1
  ).pipe(record)

export const trackExecution = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Metric.update(inFlight, 1).pipe(record),
    () => effect,
    () => Metric.update(inFlight, -1).pipe(record)
  )

const outcome = <A, E>(exit: Exit.Exit<A, E>) => {
  if (Exit.isSuccess(exit)) {
    return { "jobs.outcome": "success" }
  }

  const { reasons } = exit.cause

  const kinds = reasons.map((reason) =>
    Cause.isFailReason(reason) ? "failure" : Cause.isDieReason(reason) ? "defect" : "interrupted"
  )

  const first = kinds[0]

  const unknown = reasons.some(
    (reason) =>
      Cause.isFailReason(reason) && reason.error instanceof StorageError && reason.error.outcome === "Unknown"
  )

  const lost = reasons.some((reason) => Cause.isFailReason(reason) && reason.error instanceof LeaseLost)

  return {
    "jobs.outcome": unknown
      ? "unknown"
      : lost
        ? "lost"
        : Cause.hasInterruptsOnly(exit.cause)
          ? "interrupted"
          : "failure",
    "jobs.cause_kind": first !== undefined && kinds.every((kind) => kind === first) ? first : "mixed",
    "jobs.reason_count_bucket": reasons.length === 1 ? "1" : reasons.length === 2 ? "2" : "3+"
  }
}

/**
 * Application spans can inherit the trace without writing to the execution
 * span through annotateCurrentSpan. Application-owned loggers and spans keep
 * their own context and redaction policy.
 */
export const invoke = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.flatMap(Effect.serviceOption(Tracer.ParentSpan), (parent) =>
    parent._tag === "None" ? effect : Effect.withParentSpan(effect, Tracer.externalSpan(parent.value))
  )

/**
 * A tracer sees the entire Exit when a span ends, even for successful reads.
 * End our span with void. Replay the original Exit outside that span and before
 * restoring interruptibility so an interrupt cannot replace a finalizer defect.
 */
export const observe =
  (operation: Operation) =>
  <A, E, R>(
    effect: Effect.Effect<A, E, R>,
    ..._args: ReadonlyArray<unknown>
  ): Effect.Effect<A, E, Exclude<R, Tracer.ParentSpan>> =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const annotations = yield* References.TracerSpanAnnotations
        const links = yield* References.TracerSpanLinks
        let exit!: Exit.Exit<A, E>

        yield* Effect.gen(function* () {
          const started = yield* Clock.monotonicTimeNanos
          exit = yield* Effect.exit(restore(effect))
          const elapsed = Math.max(0, Number((yield* Clock.monotonicTimeNanos) - started) / 1e6)
          const fields = { "jobs.operation": operation, ...outcome(exit) }
          yield* Effect.annotateCurrentSpan(fields)
          yield* Metric.update(Metric.withAttributes(operations, fields), 1).pipe(record)
          yield* Metric.update(Metric.withAttributes(duration, fields), elapsed).pipe(record)

          yield* Effect.logDebug("effect-jobs operation completed").pipe(
            Effect.annotateLogs({ ...fields, "jobs.duration_ms": elapsed }),
            Effect.provideService(References.CurrentLogAnnotations, {}),
            Effect.provideService(References.CurrentLogSpans, [])
          )
        }).pipe(
          Effect.provideService(References.TracerSpanAnnotations, annotations),
          Effect.provideService(References.TracerSpanLinks, links),
          Effect.withSpan(operation, { captureStackTrace: false }),
          Effect.provideService(References.TracerSpanAnnotations, {}),
          Effect.provideService(References.TracerSpanLinks, [])
        )

        return yield* exit
      })
    )
