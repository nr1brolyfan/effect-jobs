import * as Array from "effect/Array"
import * as Boolean from "effect/Boolean"
import * as Cause from "effect/Cause"
import * as Clock from "effect/Clock"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Iterable from "effect/Iterable"
import * as Match from "effect/Match"
import * as Metric from "effect/Metric"
import * as Option from "effect/Option"
import * as Predicate from "effect/Predicate"
import * as References from "effect/References"
import * as Scope from "effect/Scope"
import * as Tracer from "effect/Tracer"
import { LeaseLost, StorageError } from "./Errors.ts"
import type * as Model from "./Model.ts"

type Operation =
  | "Jobs.submit"
  | "Jobs.transaction"
  | "Jobs.transaction.verify"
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
const storageErrors = Metric.counter("effect_jobs_storage_errors_total", { incremental: true })
const verifications = Metric.counter("effect_jobs_transaction_verifications_total", { incremental: true })

const verificationDuration = Metric.histogram("effect_jobs_transaction_verification_duration_millis", {
  boundaries: [1, 10, 100, 1_000, 10_000, 60_000, 300_000],
  attributes: { unit: "ms" }
})

const duration = Metric.histogram("effect_jobs_operation_duration_millis", {
  boundaries: [1, 10, 100, 1_000, 10_000, 60_000, 300_000],
  attributes: { unit: "ms" }
})

const inFlight = Metric.counter("effect_jobs_execution_in_flight", { incremental: false })
const outcomes = Metric.counter("effect_jobs_settlements_total", { incremental: true })
const blocked = Metric.counter("effect_jobs_allocation_blocked_total", { incremental: true })
const duplicates = Metric.counter("effect_jobs_local_skips_total", { incremental: true })
export const localSkips = (phase: "route" | "claim") => Metric.withAttributes(duplicates, { phase })

export const skipped = (phase: "route" | "claim", count: number) =>
  Boolean.match(count > 0, {
    onTrue: () => Metric.update(localSkips(phase), count).pipe(record),
    onFalse: () => Effect.void
  })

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
export const recordStorageErrors = (cause: Cause.Cause<unknown>) =>
  Effect.forEach(
    Array.filter(
      Array.map(Array.filter(cause.reasons, Cause.isFailReason), ({ error }) => error),
      (error) => error instanceof StorageError
    ),
    ({ operation, reason, outcome }) =>
      Metric.update(Metric.withAttributes(storageErrors, { operation, reason, outcome }), 1).pipe(record),
    { discard: true }
  )

export const recoveries = Metric.counter("effect_jobs_recoveries_total", { incremental: true })
export const occurrences = Metric.counter("effect_jobs_trigger_occurrences_total", { incremental: true })
export const removed = Metric.counter("effect_jobs_cleanup_roots_total", { incremental: true })
export const claims = Metric.counter("effect_jobs_claims_total", { incremental: true })
export const lost = Metric.counter("effect_jobs_lease_lost_total", { incremental: true })
export const rateClockRegression = Metric.update(
  Metric.counter("effect_jobs_rate_clock_regressions_total", { incremental: true }),
  1
).pipe(record)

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

const failureFields = <E>(cause: Cause.Cause<E>) => {
  const { reasons } = cause

  const kinds = Array.map(reasons, (reason) =>
    Match.value(reason).pipe(
      Match.tag("Fail", () => "failure"),
      Match.tag("Die", () => "defect"),
      Match.tag("Interrupt", () => "interrupted"),
      Match.exhaustive
    )
  )

  const unknown = Array.some(
    reasons,
    (reason) =>
      Cause.isFailReason(reason) && reason.error instanceof StorageError && reason.error.outcome === "Unknown"
  )

  const lost = Array.some(
    reasons,
    (reason) => Cause.isFailReason(reason) && reason.error instanceof LeaseLost
  )

  return {
    "jobs.outcome": Match.value({ unknown, lost }).pipe(
      Match.when({ unknown: true }, () => "unknown"),
      Match.when({ lost: true }, () => "lost"),
      Match.orElse(() =>
        Boolean.match(Cause.hasInterruptsOnly(cause), {
          onTrue: () => "interrupted",
          onFalse: () => "failure"
        })
      )
    ),
    "jobs.cause_kind": Array.head(kinds).pipe(
      Option.filter((first) => Array.every(kinds, (kind) => kind === first)),
      Option.getOrElse(() => "mixed")
    ),
    "jobs.reason_count_bucket": Match.value(reasons.length).pipe(
      Match.when(1, () => "1"),
      Match.when(2, () => "2"),
      Match.orElse(() => "3+")
    )
  }
}

const outcome = <A, E>(exit: Exit.Exit<A, E>) =>
  Exit.match(exit, {
    onSuccess: () => ({ "jobs.outcome": "success" }),
    onFailure: failureFields
  })

const recordVerification = <A, E>(exit: Exit.Exit<A, E>, elapsed: number) =>
  Effect.gen(function* () {
    const result = Exit.match(exit, {
      onFailure: () => "failed",
      onSuccess: (value) =>
        Boolean.match(value === true, { onTrue: () => "confirmed", onFalse: () => "unconfirmed" })
    })

    yield* Effect.annotateCurrentSpan("jobs.verification.outcome", result)
    yield* Metric.update(Metric.withAttributes(verifications, { result }), 1).pipe(record)
    yield* Metric.update(Metric.withAttributes(verificationDuration, { result }), elapsed).pipe(record)
  })

const Owned = Context.Reference<boolean>("effect-jobs/Telemetry/Owned", { defaultValue: () => false })
const annotations = Context.make(Owned, true)

/** Keep trace ancestry without giving annotateCurrentSpan or tracerLogger a writable jobs span. */
export const invoke = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.flatMap(Effect.serviceOption(Tracer.ParentSpan), (parent) => {
    // Skip disabled driver spans just as Effect does when starting a child span.
    const ancestors = Iterable.unfold(parent, (current) =>
      Option.map(
        current,
        (span) =>
          [
            span,
            Match.value(span).pipe(
              Match.tag("Span", (local) => local.parent),
              Match.orElse(() => Option.none<Tracer.AnySpan>())
            )
          ] as const
      )
    )

    // A result reader can also invoke a codec directly under an application span.
    return Iterable.findFirst(
      ancestors,
      (span) => !Predicate.isTagged(span, "Span") || !Context.get(span.annotations, Tracer.DisablePropagation)
    ).pipe(
      Option.filter((span) => Predicate.isTagged(span, "Span") && Context.get(span.annotations, Owned)),
      Option.match({
        onNone: () => effect,
        onSome: (span) => Effect.withParentSpan(effect, Tracer.externalSpan(span))
      })
    )
  })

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
        // Only the span belongs to this scope. Application resources keep their caller's scope.
        const scope = yield* Scope.make()

        const span = yield* Effect.makeSpanScoped(operation, { annotations }).pipe(
          Scope.provide(scope),
          Effect.provideService(References.TracerSpanAnnotations, {}),
          Effect.provideService(References.TracerSpanLinks, [])
        )

        const result = yield* Effect.gen(function* () {
          const started = yield* Clock.monotonicTimeNanos
          const exit = yield* Effect.exit(restore(effect))
          const elapsed = Math.max(0, Number((yield* Clock.monotonicTimeNanos) - started) / 1e6)
          const fields = { "jobs.operation": operation, ...outcome(exit) }
          yield* Effect.annotateCurrentSpan(fields)
          yield* Metric.update(Metric.withAttributes(operations, fields), 1).pipe(record)
          yield* Metric.update(Metric.withAttributes(duration, fields), elapsed).pipe(record)

          yield* Boolean.match(operation === "Jobs.transaction.verify", {
            onTrue: () => recordVerification(exit, elapsed),
            onFalse: () => Effect.void
          })

          yield* Effect.logDebug("effect-jobs operation completed").pipe(
            Effect.annotateLogs({ ...fields, "jobs.duration_ms": elapsed }),
            Effect.provideService(References.CurrentLogAnnotations, {}),
            Effect.provideService(References.CurrentLogSpans, [])
          )

          return exit
        }).pipe(
          Effect.withParentSpan(span, { captureStackTrace: false }),
          Effect.ensuring(Scope.close(scope, Exit.void))
        )

        return yield* result
      })
    )
