# Jobs observability

Start with `Jobs.execute` to investigate an attempt. Read `job.state` for
the stored result and `jobs.outcome` for the operation that produced it.
A worker can successfully record a failed job or schedule another attempt.
For authoritative history, read the run and its `Settled` events through an
authorized `Jobs.Admin` service.

## Follow a run

1. Find `Jobs.submit` by `job.id`. Check `job.name`, `job.version` and
   `job.mode`. `job.submission` distinguishes `Inserted` from `Existing`.
   For `joined`, confirm the outer transaction committed. Even a
   successful nested `Jobs.transaction` may still roll back.
2. Follow the run ID across worker invocations. `Jobs.drain` reports started,
   settled, recovered and triggered counts and `timedOut`. `Jobs.route`
   measures decoding and preparation of execution settings. The worker
   persists a completed route in a separate transaction. `Jobs.claim` can return `job.skipped` when
   no claim was acquired.
3. Check `job.queue` and `job.attempt` on `Jobs.execute`. Look for
   `job.failure`, `job.retry` (`Domain` or `Transient`) and `job.retry_at`.
   Follow `job.children` on the parent and `job.parent` on each child.
   The attempt includes scoped handler cleanup and `Jobs.settle`.
4. For workflow handoff inspect `WorkflowJob.execute`, `WorkflowJob.dispatch`
   and `WorkflowJob.redeliver`. Check outstanding notifications separately:
   a terminal job may still need a dispatcher.

Library spans end with a void success so tracers never receive a raw job
result or error at span end. The caller still receives the operation's
original `Exit`. Look for `jobs.operation` and `jobs.outcome` (`success`,
`failure`, `unknown`, `lost` or `interrupted`). Failures also carry
`jobs.cause_kind` and `jobs.reason_count_bucket` (`1`, `2`, `3+`).
At Debug level, `effect-jobs operation completed` carries the same fields
and `jobs.duration_ms`. Expect logs even for idle polls.

If a settlement reports `unknown`, inspect durable state from a fresh session.
An interrupted or uncertain write may have committed. Leave outstanding
leases to recovery and avoid replaying the business effect based on missing
telemetry. See [SQL ownership](../specs/execution.md#sql-ownership-and-failure-evidence).

On `Jobs.transaction.verify`, `jobs.verification.outcome` distinguishes
`confirmed`, `unconfirmed` and `failed`. A completed read returning false
is `unconfirmed`. A recovered `Jobs.transaction` carries
`jobs.transaction.outcome = reconciled`. Investigate rising verification
counts even when callers see success.

## Measure throughput and pressure

All names in this table use the `effect_jobs_` prefix. Metrics update
independently of log level and trace sampling. Verify exported names and
units in your collector before configuring alerts.

| Metric suffix | Interpretation |
| --- | --- |
| `operation_total`, `operation_duration_millis` | Operation count and monotonic elapsed milliseconds by operation, outcome and optional cause fields. Nested operations overlap. |
| `transaction_verifications_total`, `transaction_verification_duration_millis` | Verification calls and elapsed milliseconds by `result`, including time spent retrying reads. |
| `storage_errors_total` | Storage errors observed at SQL transaction boundaries by `operation`, `reason` and `outcome`. Nested boundaries can observe the same error. |
| `claims_total`, `execution_in_flight` | Acquired claims and current executions. The latter is an up/down counter. |
| `settlements_total` | Confirmed settlements by `state`, `failure` and `retry`. Unknown commits are excluded. Parent joins add no extra handler invocation. |
| `queue_latency_millis` | Wall time between current availability and claim, including contention. Clock skew and jumps can distort it. |
| `slot_wait_millis` | Monotonic time from the candidate batch to local capacity acquisition. |
| `allocation_blocked_total` | Denied rules by `algorithm`, including decisions followed by rollback. |
| `local_skips_total` | Duplicate tickets skipped on overlapping pages of one Store, by `phase` (`route` or `claim`). These attempts never reach storage. |
| `rate_clock_regressions_total` | Allocation checks where at least one rate meter was ahead of the worker clock, including decisions followed by rollback. Check host synchronization. |
| `lease_lost_total`, `recoveries_total` | Lease losses and recovered work. Investigate long attempts, timeouts and heartbeat delays. |
| `trigger_occurrences_total`, `cleanup_roots_total` | Trigger occurrences and roots removed by cleanup. |
| `workflow_delivered_total`, `workflow_delivery_failures_total`, `workflow_cancellation_failures_total` | Workflow handoff and cancellation outcomes. |

For a Prometheus mapping that replaces label dots with underscores and
preserves these metric names:

```promql
sum by (state, retry) (rate(effect_jobs_settlements_total[5m]))
sum by (jobs_operation) (rate(effect_jobs_operation_total{jobs_outcome="unknown"}[5m]))
histogram_quantile(0.95, sum by (le) (rate(effect_jobs_operation_duration_millis_bucket{jobs_operation="Jobs.execute"}[5m])))
```

Compare slot wait and in-flight work with local worker capacity. High queue
latency with low local utilization warrants checking paused queues, missing
handlers, competing workers and allocation denials.

## Sample queue health explicitly

Grant `Jobs.Admin` only to a caller authorized for the whole namespace.
Schedule one reporter per namespace and metric registry at the host boundary:

```ts
import * as Effect from "effect/Effect"
import { Jobs } from "effect-jobs"

const sample = Effect.flatMap(Jobs.Admin, (admin) =>
  admin.diagnostics({ limit: 500, publish: true })
)
```

First compare `effect_jobs_diagnostics_observed_at_millis` (Unix epoch
milliseconds, unit `ms`) with the current time on a synchronized host.
Failed reads leave the previous gauges intact. If
`effect_jobs_diagnostics_saturated` is `1`, all counts and ages are lower
bounds, even zero. No background reporter starts on import.

`effect_jobs_queue_depth` includes scheduled and retrying jobs.
`effect_jobs_queue_due` can include blocked work. Compare it with
`effect_jobs_oldest_pending_millis`, `effect_jobs_expired_leases`,
`effect_jobs_waiting_for_children` and `effect_jobs_workflow_pending`.
An expired lease permits recovery. Its owner may still renew or settle.
Check the run's events for a committed recovery before inferring loss of ownership.
For investigation, pass `supported: catalog.jobs` and follow each `next`
cursor as `after` without publishing. Pages may change during a sweep.
See [queue diagnostics](../specs/execution.md#queue-diagnostics).

## Protect application data

Supply the tracer, loggers, metric registry, sampling and resource labels
at invocation. Choose trace-safe job and queue names. Keep run IDs out of
metric labels. Avoid exporting payloads, results, errors, request metadata,
operator evidence, worker IDs, tokens, resource keys or SQL. Library signals
isolate ambient annotations. Transaction bodies, handlers and schema
transformations inherit the jobs trace through an external parent. Their
`Effect.logInfo` calls still reach application loggers. To record span events
or use `Effect.annotateCurrentSpan`, open an application span with
`Effect.withSpan`. Redact application logs, spans, SQL and workflow records
before export.

Bound source records, serialized bytes, concurrent requests and shutdown
time. Count delivery failures and drops independently. Local admission and
HTTP acceptance each give different evidence; check retention at the
destination. Synchronous sink defects propagate to the caller. Keep network
delivery outside the job's critical path.

Use the [review checklist](observability-checklist.md). The source repository
includes a checked example in `docs/ai/Observability.ts` and a synthetic OTLP
qualification guide in `tests/qualification/observability/README.md`.
