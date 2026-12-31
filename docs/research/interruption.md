# Interruption, cleanup and evidence of commit

## Follow-up decisions

The [original audit](https://github.com/nr1brolyfan/effect-jobs/blob/e0e75b20e2fae1bd0ab86700a9fad43b0cde7d5b/docs/research/interruption.md)
preserves the source locations used in the experiments below. For current
behavior, see the [execution contract](../../specs/execution.md).

- Keep all three masks, the owner permit and the closed-frame check.
  The jobs frame closes before the driver commits. Use `forkScoped` inside
  `Jobs.transaction(Effect.scoped(body))` for children sharing the transaction.
- Synchronous telemetry defects propagate. A reporting defect can occur
  after commit; check durable evidence before repeating a write.
- Workflow now shares the outer commit verifier and checks the exact run ID
  and deferred token. Mixed interruptions reach the activity retry policy.
- The SQL adapter now unwraps promoted application failures. The six codec
  mappings use `Effect.mapError`.

## Original audit

Research snapshot: `168a9172`, Effect 4.2.2, Alchemy 2.0.0-beta.88,
Drizzle `2d5cc5b`. The [execution contract](../../specs/execution.md) and
[retry policy](../../specs/retry-policy.md) define the intended behavior.
This review describes observed behavior and proposed changes. The experiments
used temporary Vitest transforms; the library implementation is unchanged.

**Keep the three explicit `uninterruptibleMask` boundaries for now.** Removing
each one independently lost evidence or exposed a driver defect. The highest
priority is a transaction shutdown that can wait indefinitely. Next, preserve
the original cause when telemetry fails, tighten workflow reconciliation and
remove private SQL wrappers from the public cause. Six codec handlers can be
simplified independently.

## What interruption means here

There are three different events to test:

1. A computation returns `Effect.interrupt` or an explicit `Cause` containing
   an interrupt. This failure can reach ordinary cause handlers.
2. Another fiber interrupts a live operation. While interruptible, the runtime
   skips recovery continuations and can drop `Fail` reasons when doing so.
   `Effect.exit` and `catchCause` inside that fiber are insufficient to
   guarantee observation. Use `Fiber.await` from the owner to inspect the
   final exit. `onExit`, `onError`, `onInterrupt` and `ensuring` protect
   their cleanup by default. `restore` returns to the **incoming** interrupt
   status; inside an already masked caller it can be the identity function.
3. The host stops executing JavaScript. No local cleanup, telemetry flush,
   callback or verification read is guaranteed. Only previously committed
   state and independent recovery survive.

The distinction follows from `effect/src/internal/core.ts:630–659`
(`exitFailCause`) and `internal/effect.ts:4355–4444, 4750–4828` in the
installed package. Another subtlety: if both the body and its finalizer fail
and either dies, `combineFinalizerCause` can promote typed failures to defects.
`Cause.combine` also deduplicates reasons. Use `Cause.fromReasons` when two
equal errors represent two separate observations, as in write plus verification.

## Mask experiments

Each negative control below changed one boundary at a time. For the first
three, the transform replaced `uninterruptibleMask(f)` with `f(identity)`.
Disable Vitest's `fsModuleCache` when comparing transforms of the same files.

| Boundary | Control result | Decision |
| --- | --- | --- |
| [Jobs.verified](../../src/core/Jobs.ts#L59-L116) | Interrupted the fiber after a successful memory transaction lost its reply and the verifier signalled entry. Baseline: `Fail(Unknown) + Interrupt`. Without this mask: `Interrupt`. | Keep `restore(write)` and `restore(check)`. Only the evidence handling belongs in the protected section. |
| [Telemetry.observe](../../src/core/Telemetry.ts#L218-L268) | Removing only this mask also lost `Unknown` in the same experiment. The ordinary telemetry suite still passed. | Preserve the protected transfer of the exit through reporting and span closure. A plain `withSpan` also gives the tracer raw success and failure values. |
| [Connection.begin](../../src/drizzle/Connection.ts#L122-L184) | Without this mask the existing [interrupted rollback test](../../tests/runtime/Transactions.ts#L161-L187) observed a `Die` on Bun SQLite. | Keep driver execution under `restore` and normalize the result under the mask. Effect SQL already owns transaction control. |
| [WorkflowJob.execute](../../src/WorkflowJob.ts#L149-L197) | Restoring just the submission activity caused scheduling-dependent failures. Two parallel replay cases timed out at five operations per yield. In a separate run at 2,048 operations a sibling remained `Queued` instead of `Cancelled`. | Keep registration protected pending a protocol for interrupted registration. This experiment does not prove that every operation needs masking. |

The [verification regression test](../../tests/execution/Verification.test.ts)
uses a `Deferred` barrier, an external `Fiber.interrupt` and `Fiber.await`.
The pre-existing case returning `Effect.interrupt` from `verify` passed even
without the verifier mask. Keep both tests.

The other two plain `uninterruptible` uses have different costs.
[Diagnostics.publish](../../src/core/Diagnostics.ts#L114-L128) performs eight
local metric updates, ending with freshness. This is reasonable and does
not make the series atomic to observers. Workflow receipt release can wait
for a real connection and locks. Bound these waits at the driver and host.
Audit the interval between clearing `waiting`, validating the receipt and
entering `release`: a failed check deliberately retains evidence, but an
interrupt in that interval also needs a recovery path. Exercise that case
before shrinking protection. A job deadline alone cannot release a workflow pin.

## Findings and reproduction

### 1. A transaction can wait for its own child during cancellation

[Client.guard](../../src/storage/Client.ts#L94-L118) closes the owner under
`owner.lock.withPermit` in `onExit`. A [nested transaction](../../src/storage/Client.ts#L177-L210)
can hold that permit. The runtime interrupts ordinary children after the
parent's exit continuations finish (`internal/effect.ts:689–702`). Thus the
parent can wait for a child whose interruption depends on the parent finishing.

Reproduced with `TestJobs.layer`, even when the parent explicitly joins:

```ts
const nested = Jobs.transaction(
  Effect.andThen(Deferred.succeed(entered, undefined), Deferred.await(release))
)
const outer = Jobs.transaction(Effect.gen(function* () {
  const child = yield* Effect.forkChild(nested)
  yield* Deferred.await(entered)
  return yield* Fiber.join(child)
}))
```

Fork `outer`, await `entered`, fork `Fiber.interrupt(outerFiber)` and advance
`TestClock` by one second. The interrupting fiber remains pending until
`release` is completed. With no independent release this can block shutdown.
The reproduction used the shared transaction owner with memory storage.

**Immediate guidance:** prefer sequential savepoints. For necessary child
work use `Jobs.transaction(Effect.scoped(body))` with `Effect.forkScoped`
inside `body` and join before success. That variant completed cancellation
before release. An outer scope around the transaction closes too late.
For a library fix, give transaction-owned children a cancellation path before
waiting for the permit. Test interrupted joins, child rollback failure and
subsequent pool reuse on each driver. Never unlock or return the connection
while a child can still use it.

### 2. A synchronous telemetry defect can erase commit uncertainty

In [observe](../../src/core/Telemetry.ts#L240-L266) the operation exit is a
local value until reporting finishes. If the debug logger throws, the
generator never returns that value. Reproduced by changing the successful
operation in the [throwing logger fixture](../../tests/execution/ExporterIsolation.test.ts#L234-L257)
to `Effect.fail(new Jobs.StorageError({ operation: "transaction", outcome:
"Unknown", reason: "Connection" }))` and observing `Jobs.transaction`.
The caller received only `Die(sink)`. The [observability guide](../observability.md)
promises the original exit and propagation of synchronous sink defects.

Capture the reporting and span-close exit separately. On two failures,
preserve both sets of reasons, including the typed `Unknown`; on successful
work keep propagating the sink defect. Ensure the private scope closes even
if clock access or reporting fails, always with `Exit.void`. A simpler
`acquireUseRelease` prototype passed the external cancellation test but
produced `Die + Die` on the double failure. A runtime prototype
combining reasons passed the double-failure probe and the existing telemetry,
exporter and verification suites. Add fault injection for span end, counters
and external cancellation before adopting it. Never export the combined
cause as an attribute.

### 3. Workflow registration uses a weaker recovery rule

[WorkflowJob.register](../../src/WorkflowJob.ts#L60-L99) saves the provisional
ID inside the body, handles `StorageError` by tag, and uses `Effect.option`
on the read. In Effect 4.2.2 a recoverable `Fail` can be selected from
`Fail + Interrupt` when the interrupt is part of the supplied cause and
there is no defect. The read can also lose its own typed failure.

In the [lost-reply workflow fixture](../../tests/execution/Workflow.test.ts#L480-L512),
inject `Effect.failCause(Cause.combine(Cause.fail(unknown), Cause.interrupt(123)))`
after a real in-memory commit. The step read back the token, suspended,
then completed after drain and dispatch. This is a synthetic mixed exit,
distinct from externally killing that workflow fiber. The exact ID and
token were present; the issue is the discarded interrupt. The ordinary
transaction verifier refuses this cause.

Prefer one policy: only verify a single `Fail(StorageError(transaction,
Unknown))` after a clean outer body. Reuse `Jobs.transaction({ verify })`
with a fresh read of the **exact ID and deferred token**. Keep the stable
activity key and journal slot. A matching existing step can establish that
step's identity; it cannot prove an unrelated business write committed.
Treat only a clean missing row or mismatch as unconfirmed. Keep a failed
read distinguishable from absence and sanitize at the workflow journal
boundary. Test mixed causes again after the engine's own interrupt/retry
handling. A prototype passed the 16 workflow tests after forwarding
`prepared` in the fault-injection adapter. Confirm outermost ownership,
journal encoding and pin recovery before switching.

### 4. A rollback defect can expose private application wrappers

On disposable Bun SQLite, start a nested `Jobs.transaction`, release its
savepoint manually in the test as in the interrupted-rollback fixture, then
`Effect.fail("app")`. Let the failure propagate through the outer transaction.
The exit contained `Fail("app"), Die(ApplicationFailure), Fail(Unknown),
Die(ApplicationFailure)`. The original error and uncertainty survive, but
the extra defects affect typed recovery and telemetry.

Effect SQL turns failed rollback into a defect. Effect's finalizer logic
then promotes the adapter's typed wrapper. [transactionFailure](../../src/drizzle/Connection.ts#L72-L100)
unwraps it only in the `Fail` branch. A prototype recognizing that private
wrapper in `Die` and restoring its annotated typed reason produced the two
expected failures and passed the 32 SQLite tests. Check PostgreSQL and DO
SQLite, preserve genuine application defects, and retain the independent
guard against recovering a SQL cleanup defect after a successful body.

## What can be simpler

- Replace six `catchCause(c => failCause(Cause.map(c, f)))` sites in
  [JobPayload](../../src/JobPayload.ts#L228-L242) and
  [JobPayloadCodec](../../src/JobPayloadCodec.ts) with `Effect.mapError(f)`.
  The comment about mixed reasons is stale for this pin. `internal/effect.ts:291–305,3519–3533`
  maps every `Fail`, preserving annotations, defects and interrupts. All
  55 codec tests passed with the substitution. Keep the [projection probe](../../src/internal/codec/ProtectedProjection.ts#L391-L400):
  only an all-failure cause permits trying a different schema.
- [Job.execute](../../src/core/Job.ts#L245-L282) can express the immediate
  `exit` / `Exit.match` as `matchCauseEffect` if that improves readability.
  Keep the scope inside classification so application finalizers see the
  handler's exit. A single domain error, composite failure and interruption
  require different durable actions.
- Retain [rollback-only hooks](../../src/core/Handle.ts#L235-L238), the
  [operator refusal check](../../src/storage/Operations.ts#L18-L55), and
  `acquireUseRelease` for in-flight metrics. These enforce independent
  invariants. A blanket `catchTag`, `ignore` or `retry` would change behavior.
- [Executor](../../src/core/Executor.ts#L88-L131) and
  [Routing](../../src/core/Routing.ts#L26-L45) observe children so one
  self-interruption leaves a recoverable lease or an unrouted ticket without
  stopping siblings. Today `hasInterrupts` followed by a fresh `Effect.interrupt`
  discards other reasons on some paths. A skipped settlement can appear as
  successful `Jobs.execute`, and a routing defect can become `InvalidData`.
  Preserve the durable policy while recording bounded fields for mixed
  causes and skipped settlement **before** conversion. Review whether an
  infrastructure defect in a decoder should permanently reject a valid job.
  [Workflow dispatch](../../src/WorkflowJob.ts#L300-L320) similarly counts
  non-interruption defects as failed sends; distinguish these from ordinary
  delivery errors without logging the token or cause.

## Comparison with the pinned ecosystem

Source paths below are relative to the installed packages in `node_modules`.

| Implementation | Relevant design |
| --- | --- |
| `effect/src/persistence/PersistedQueue.ts:314–333,1024–1046` | Restores a blocking take, decrements takers in `onExit`, and distinguishes pure interruption from bad input. Its mixed-cause dead-letter policy differs from jobs routing. |
| `effect/src/sql/SqlClient.ts:809–954`, `drizzle-orm/effect-sqlite-do/session.js:33` | Drizzle delegates to Effect SQL. SQL masks ownership and control, restores the body and protects rollback. Jobs adds application evidence and rollback-only semantics. |
| `@effect/sql-sqlite-do/src/SqliteClient.ts:179–245` | Restores acquisition, delegates to SQL, parks the storage callback, waits for closure and suppresses scheduler yields while the input gate is closed. Keep timers and remote I/O outside this transaction. |
| `effect/src/workflow/Workflow.ts:725–802,941–966,1048–1052` and `DurableDeferred.ts:326–334` | Uses a child and interruptible join, workflow-specific terminal finalizers and separate handling for mixed interrupts. `withCompensation` restores the work; jobs additionally has to recover a prior journal entry on replay. |
| `effect/src/cluster/Sharding.ts:564–584` and `effect/src/observability/OtlpExporter.ts:381–454` | Cluster monitors slow release and blocks reacquisition. The exporter can abandon buffered telemetry after bounded shutdown. A transaction or external delivery cannot safely use the latter policy. |
| `alchemy/src/Workers/Workerd/AlarmCallback.ts:473–568` | Persists a recovery wake before the handler, propagates interruption and logs other failures. Keep [callbackFailure](../../src/Alchemy.ts#L89-L99) sanitized. Returning success on failure would acknowledge work. |

## Host implications

**Cloudflare.** Use bounded `drain` per callback. The default 20 seconds
limits the work phase. [Worker.cycle](../../src/core/Worker.ts#L410-L455)
still reads the next wake and the scope still closes. Local reconciliation
and remote scheduling also run outside the inner budget. The coordinator's
extra five seconds cover installation and drain, excluding the subsequent
scheduling lock. In a `TestClock` probe, a 10 ms drain was still pending at
100 ms while a handler finalizer waited on a `Deferred`. Releasing it yielded
`started: 1, settled: 0, exhausted: true` and a recoverable `Running` claim.

- Alchemy's `Workers/Workerd/HttpServer.ts:24–83` bridges supported
  [request aborts](https://developers.cloudflare.com/workers/runtime-apis/request/)
  to fiber interruption and registers cleanup with
  [HTTP `waitUntil`](https://developers.cloudflare.com/workers/runtime-apis/context/#waituntil)
  (up to 30 seconds shared after response or disconnect). A DO has
  [different lifetime rules](https://developers.cloudflare.com/durable-objects/api/state/#waituntil)
  and [no guaranteed shutdown hook](https://developers.cloudflare.com/durable-objects/concepts/durable-object-lifecycle/#working-without-shutdown-hooks).
- [Alarm delivery](https://developers.cloudflare.com/durable-objects/api/alarms/)
  is at least once with up to six native retries on uncaught failure.
  [Alarm wall time](https://developers.cloudflare.com/durable-objects/platform/limits/)
  is 15 minutes; the default CPU budget is 30 seconds. Keep Alchemy's
  durable prearm, transactional wake reconciliation and independent repair.
  Use per-invocation remote connections and disable [Hyperdrive caching](https://developers.cloudflare.com/hyperdrive/concepts/query-caching/)
  for verification reads.
- On deployed Workers [timers advance after I/O](https://developers.cloudflare.com/workers/runtime-apis/performance/).
  Local timing can differ. Limit synchronous CPU work and allow slack for
  heartbeats, database cleanup and alarm writes. A JavaScript timeout cannot
  preempt a synchronous handler.

**Long-running Node/Bun workers.** Own `Jobs.run` in the host scope.
`@effect/platform-node-shared/src/NodeRuntime.ts:61–83` interrupts the main
fiber on shutdown signals. Stop new admissions, then allow the current
cycle to finish within [shutdown grace](../../src/core/Worker.ts#L457-L490)
(default 30 seconds). Reserve additional host time for child interruption,
connection release and bounded exporter flush. Set finite pool acquisition,
lock, statement and provider deadlines. Supervise failed polling loops with
backoff and alert on persistent defects. Never replay a business transaction
as a generic restart policy.

On both hosts distinguish **handler timeout** (settle `Timeout` when still
authorized), **pass interruption** (recover outstanding leases) and **lost
acknowledgement** (inspect durable evidence). Use an inserted run or a unique
business receipt, an operator key, or the workflow ID and token as appropriate.
For uncertain settlement read run state and events; reconcile the external
provider separately with a stable business key. Monitor unknown commits,
verification failures, expired leases, pending signals and shutdown latency.

## Evidence limits

Baseline checks covered 223 core and execution tests, PostgreSQL on Node and
Bun, SQLite on Bun, [process death after delivery](../../tests/integration/worker-crash/README.md),
the [local Alchemy coordinator](../../examples/cloudflare-alchemy/tests/Qualification.ts)
and [local DO SQLite on workerd](../../tests/qualification/do-sqlite-alchemy/Qualification.mts).
The coordinator recovered a missed wake using its recurring sweep. The DO
suite includes rollback, alarm retry, bounded passes, eviction and repair.
The crash test uses a real `SIGKILL` and a provider ledger. Runtime
variants were exploratory, without production type or release qualification.
Hosted disconnections, managed Hyperdrive and production CPU limits remain
unverified. Recheck the runtime internals and negative controls on upgrades.
