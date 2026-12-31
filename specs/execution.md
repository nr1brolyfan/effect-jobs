# Execution contract — 0.2.0

The public API follows the [contract-first design](job-api-design-proposal.md).
This contract settles the implementation choices below. Experiments, candidate
features and proposed defaults elsewhere in the proposal are not release claims.
The alpha.6 source API is retired; it has no compatibility exports.

## Boundaries

* `Job.make(name, schemas)` is an inert declaration. A producer imports that
  contract and uses `submit`. `handle` and the handler's required services
  belong to the consumer. No queue starts, migrates, registers globals or
  connects to storage on import.
* `Jobs` composes contracts and validates installations. Worker installation
  exposes bounded `drain` and a long-running polling Effect. The caller chooses
  which to run and owns its scope. The same worker can process a single alarm.
* The public operations use the portable store. The store composes conditional
  transitions from queries and a transaction owner. Only dialect adapters
  import Drizzle. Memory uses the same transition rules as durable storage.
* Names and versions identify contracts within an application-selected
  namespace. A key deduplicates one such contract in that namespace. The
  application derives it from stable business identity. Matching content returns
  the first run unchanged. Conflicting content fails. Removing all evidence
  ends the deduplication window. A key alone is never authorization.
* Use the same database object and Effect transaction context for both writes.
  SQL producers default to joined mode. Standalone production is an explicit
  choice and cannot start another transaction inside the configured client's
  transaction. Observe the outer transaction result before acting on a run ID.
  An uncertain commit requires reconciliation; the adapter never retries the
  business transaction.

## Clocks

Memory, PostgreSQL and SQLite use the invoking Effect's `Clock.currentTimeMillis`
for durable timestamps and time comparisons. A store does not capture the
clock at installation. Claims sample after locking the run and its meters;
recovery and owner writes recheck the locked run with a fresh sample.
`Clock.monotonicTimeNanos` measures local handler duration.

Synchronize all participating hosts and monitor clock skew. Skew and clock
jumps can advance or delay scheduled work, retries (including `retryAfter`),
lease recovery, deadlines, triggers and cleanup. A fast clock can allow a
second invocation while the first is running or delete retained data early.
Rate meters keep their last accounting time if the clock moves backward.

## SQL ownership and failure evidence

The joined boundary is `Jobs.transaction(body)`. It enters the Effect SQL
transaction of the Drizzle database passed to the store. Drizzle statements in
`body` use that database directly. A nested boundary on this client uses a
savepoint. A surrounding `db.transaction` can still roll back the entire
operation. The surrounding callback alone cannot enforce rollback after an
application catches a submission error, so a bare `db.transaction` is
insufficient for joined production. A failed joined submission closes its
boundary to further work even if the application catches the error. This
includes a mismatched client or transaction level, instrumentation failures
and interruption while waiting for another submit or savepoint.

Use sequential nested `Jobs.transaction` calls for optional work. A sequential
failure rolls back its own savepoint. A savepoint belongs to the connection,
so a rollback can also undo a concurrent Drizzle statement. When the nested
boundary runs in another fiber or overlaps a live sibling, its rollback makes
the enclosing jobs boundary rollback-only. This conservative rule applies even
when the sibling only submits jobs or starts from a captured outer runtime
during the savepoint. Finish all fibers before returning. Keep
the inherited Effect supervisor in place and never run an independent Drizzle
savepoint concurrently with work on the same connection. `Jobs.transaction`
cannot guard work outside its scope, including a surrounding `db.transaction`.

When a child must share the transaction, give it a scope **inside** the
transaction and join it there:

```ts
const body = Effect.gen(function* () {
  const child = yield* Effect.forkScoped(work)
  return yield* Fiber.join(child)
})

yield* Jobs.transaction(Effect.scoped(body))
```

`forkChild` attaches to the parent fiber, which can outlive the transaction.
Interruption can end a `join` while the child still holds the transaction's
permit. Closing the inner scope interrupts scoped children and waits for
their cleanup before the owner waits for that permit. Bound any external
I/O and cleanup. The owner rejects captured contexts once the body closes,
even while the driver is still preparing to commit.

The adapter checks the current transaction level by reference, verifies that
it is still active, and rejects mixed PostgreSQL, Bun SQLite and DO SQLite
transaction scopes. Those checks rely on the pinned Effect driver's transaction
keys. In the pinned PostgreSQL transport a disconnected session can suppress
the rollback statement; the adapter also checks its connection state when a
body fails. A failed transaction control adds `StorageError` with outcome
`Unknown` to the cause, preserving independent application errors and
interruptions. Inspect the complete `Exit` at this boundary. Treat interrupted
or uncertain writes as provisional until a fresh session reads their durable
identities. Do not retry the whole business effect as a response to this error.

### Verifying an uncertain commit

`body.pipe(Jobs.transaction({ verify: (value) => ... }))` requires ownership
of the outermost transaction. An active transaction rejects this form with
`TransactionRequired` (`outermost`) before the body runs. Ordinary inner
`Jobs.transaction` savepoints remain available. On a clean body success
followed by an uncertain commit, the owner invokes `verify` once outside the
closed transaction. Only `true` recovers the original body value. `false`
keeps the original unknown outcome; a failed check preserves both causes.
Begin, body, rollback and savepoint failures, independent defects and
interruptions cannot be recovered as success. No check runs on normal commit.

Read fresh, authoritative evidence unique to this write. A retained run from
an `Inserted` submission in this transaction can witness the commit through
`run.exists`. An `Existing` run cannot. A business receipt can serve the
same purpose. Keep checks read-only. Missing evidence does not establish
rollback. The provisional value lives only for this invocation; use durable
application receipts for recovery after process loss. Verification does not
replay business logic or after-commit hooks.

For example, a registration can return its user and newly inserted
notification from the body, then expose only the user after confirmation:

```ts
const register = Effect.gen(function* () {
  yield* db.insert(users).values(user)
  const run = yield* Notification.submit(event, { key: operationId })
  if (run.submission === "Existing") return yield* new RegistrationConflict()
  yield* db.insert(receipts).values({ operationId, jobId: run.id })
  return { user, run }
}).pipe(
  Jobs.transaction({
    verify: ({ run }) =>
      run.exists.pipe(
        Effect.retry({
          times: 3,
          schedule: Schedule.exponential("100 millis"),
          while: Jobs.isTransientError
        })
      )
  }),
  Effect.map(({ user }) => user)
)
```

`StorageError.reason` classifies the failure independently of `outcome`.
`Jobs.isTransientError` recognizes `Connection`, `Deadlock`, `Serialization`,
`LockTimeout` and `StatementTimeout`. The adapter maps unsupported driver
errors to `Other` and keeps raw SQL and parameters private. Application
queries keep their own error types. Bound retries to the read: a transient
error may accompany a committed write. `Effect.retry` leaves `false` alone.
An unresolved operation still requires reconciliation by the application.

### SQL adapters

The PostgreSQL and SQLite migration arrays are ordered DDL for the application
migrator. All runtime DML uses the Drizzle query builders. The two dialects
share the wire schemas and selection predicates. Both migrations retain
`ej_clock` and its seed row unchanged. Neither adapter uses it at runtime.
PostgreSQL uses row locks with `SKIP LOCKED` for competing owners. SQLite
requires a writer-serializing driver: Bun SQLite with `BEGIN IMMEDIATE`, or
the Effect DO client with full `storage`. Only one DO can participate in a
local commit. Do not wait on a timer inside its transaction.

The pinned Drizzle build is `0.0.0-preview-2d5cc5b` from
`2d5cc5bb70c47cbba6ce7c9f1a04503073b91caf`. The Effect SQL and Drizzle
adapters must resolve the same Effect runtime and the same database client.
Qualify any change to the driver, including its transaction implementation.

## Alchemy and SQLite Durable Objects

`effect-jobs/alchemy` registers a named callback in the instance constructor.
Use `Cloudflare.DurableObjectCallbacks`, one database made with full
`state.raw.storage`, and a complete catalog for each storage namespace.
Install the schema through the application's own migration before attaching
the worker. All producers in the object must use the same store. Multiple
namespaces can share Alchemy's alarm. Do not write the native alarm directly.

The callback row, alarm, job and domain writes share the object's storage
transaction. A producer can move the requested wake earlier. After each
bounded pass, a fresh read of outstanding work and replacement or cancellation
of the wake share one transaction. This closes the race with a concurrent
producer. Defaults are ten claims, a 20-second execution budget and a
one-second cooldown for work already due. Budget expiry interrupts the pass;
the last lease is still recoverable. Leave time for finalization and storage
I/O within the platform's request budget. Alchemy prearms delivery recovery
and may delay failed callbacks beyond the time reported by `pending`.
Initialization checks for omitted wakes. An authorized `repair` recomputes
the wake and resets delivery backoff. A dormant object needs an independent
request if the platform loses its alarm.

## Alchemy and remote databases

`coordinator(name, workerLayer, options)` binds an Alchemy Durable Object
to a remote worker installation. Each callback builds its layer in a new
scope and closes it before returning. Acquire the Hyperdrive connection
string and the Drizzle `/cf` pool in that scope. Disable Hyperdrive query
caching. A Worker request uses its own producer scope. Neither an SQL
session nor an in-memory queue is shared across these invocations.
The coordinator retains bounded scan positions across alarms and repair
passes in the same instance. Eviction resets those positions; durable
claims, deliveries and schedules remain in storage.

Call the coordinator's `arm` before accepting the first write, including
when bootstrapping a worker whose only source of work is recurring triggers.
Install the corresponding handlers alongside the triggers. The example verifies the
repair schedule before each mutation. Wake the coordinator **after** the
outermost SQL commit. A failed or delayed wake cannot invalidate that
commit. A recurring callback sweeps the database independently of traffic;
the default interval is one minute. Keep the name and recurrence stable
while a schedule is installed. Use a single logical object per coordinated
catalog or explicitly account for redundant sweeps.

An invocation reports `observedAt` and `nextWakeUp` in epoch milliseconds.
Calculate relative waits from those values. An earlier submission during a
drain takes precedence over that drain's stale observation. The operator
must monitor callback failures and maintain a separate repair path for a
permanently unavailable coordinator. The local Hyperdrive binding talks
directly to PostgreSQL; managed pooling, TLS and network failure behavior
require separate qualification.

## Execution and retention

* Claim, execution and settlement are separate. The handler runs outside
  storage transactions. After decoding input and before invoking the handler,
  the worker rechecks that it owns a `Running` claim, the lease is unexpired
  and any deadline is still in the future.
* At `leaseUntil <= now` recovery may proceed. Only a committed recovery or
  another transition that ends the claim revokes ownership. Until then, the
  worker can still renew, report progress or settle if the run is active and
  its worker ID, attempt and generation match. Only `Running` claims renew;
  renewal never shortens a lease. An elapsed deadline blocks renewal and
  progress. Settlement and recovery honor cancellation first, then deadline
  expiry, then ordinary outcomes. Revocation cannot undo a remote side effect.
* A handler receives decoded input. `Job.Current` supplies the run ID, attempt,
  progress and cancellation check. The worker owns settlement. Domain failures,
  transient failures, defects, lease loss and cancellation have distinct paths.
  Automatic retry keeps the run ID; manual retry creates a linked successor.
  `Current.attempt` counts claims. The `Retry` decision counts completed
  handler failures and includes the initial attempt. A crash or acknowledged
  pause does not consume that budget. Retry delays start at settlement.
  The resulting timestamp, including jitter, is durable.
  A custom retry predicate or decision belongs to the job version. Keep its
  code stable; different closures with the same configuration are indistinguishable.
* Waiting consumes no worker capacity. A returned children plan ends the
  parent's handler. Registration, terminal child accounting and the decision
  to join are durable. Results follow input order. For continuations and
  replay use Effect Workflow.
  The parent deadline applies to every child. A cancelling parent waits for
  the remaining children to settle or lose ownership. A child's terminal
  transition and its parent accounting are in the same commit, with the
  parent locked first. A plan accepts up to 1,000 children in one level,
  4,194,304 combined input and projection code units, and a 65,536-byte
  encoded aggregate. Use durable references for larger values.
* The application owns migrations, provider idempotency, operator authorization
  and any longer domain retention requirement. No automatic purge runs on
  startup. Use separate tables for new writes. Never change a registered
  migration, silently reinterpret an old policy, or run two different
  protocols against the same rows.

## Tracing and metrics

The worker opens a separate Effect scope for each input routing operation
and for each attempt. A handler can acquire scoped resources. Finalizers
finish before settlement. Provider services belong to the installation;
the invocation supplies its clock, trace parent, loggers and metric registry.

Library spans end with a void success, including on failure. Read
`jobs.outcome`, `jobs.cause_kind` and `jobs.reason_count_bucket` for the
operation outcome. A successfully stored failed job has a successful
settlement operation. Its `Jobs.execute` span includes `job.state`, attempt,
job name, queue, version, run ID and, when applicable, parent ID, plan size,
failure class or retry class and scheduled time. Submission spans distinguish
joined and standalone requests. A joined ID is provisional until the outer
commit. Durable `Settled` events distinguish `Domain` and `Transient` retries.

Use the `effect_jobs_` metrics to measure claims, confirmed settlements,
lease loss, recovery, trigger occurrences, blocked allocation decisions,
workflow delivery, cleanup and in-flight executions. Operation and local
slot-wait histograms use monotonic milliseconds; queue latency measures
wall time from the current availability to a successful claim. Allocation
contention counts denied rules even if a later statement rolls back. Confirmed
settlement metrics exclude unknown commits and do not count parent joins as
additional handler executions. No run or tenant identifiers are metric labels.

Library debug logs, metrics and spans exclude ambient request annotations,
application failures, payloads, results, SQL, tokens, worker IDs, resource
keys and operator evidence. Job and queue names must be safe to trace.
Job queries and transaction control disable driver spans that would expose
raw exits. Application SQL, schema services, providers, the workflow engine
and exporters retain their own telemetry policies. Configure redaction and
bounded export outside job execution. Synchronous sink defects propagate.
An exception while reporting a completed transaction can surface after
commit. Check durable evidence before repeating a write after a defect.

### Queue diagnostics

`admin.diagnostics({ queue, supported: catalog.jobs, limit, after })` returns
one insertion-ordered page of counts for unfinished jobs and undelivered
workflow notifications. All arguments are optional. The default limit is 100
and the maximum is 500. The storage query reads one lookahead row and projects
only scheduling, contract, paused queue and notification presence fields. The
`ej_observation` index skips terminal history with a cleanup time. A non-null
`next` is a continuation cursor: pass it as `after` with the same filters.
Pages can change between calls. Restart sweeps to observe concurrent writes.

`depth` includes queued, scheduled and retrying jobs. `due` counts those whose
availability has arrived and deadline has not elapsed, including rows blocked
by a pause, unavailable handler, FIFO or permit. `oldestPendingMillis` is the
greatest age since availability among those due rows, or zero. `leased`
includes `expiredLeases`, the claims with `leaseUntil <= observedAt`.
These claims may still renew or settle. Paused runs, waiting families, elapsed
deadlines and pending workflow deliveries are separate counts. `unsupported`
counts unfinished runs outside the supplied name/version set and `missing`
lists distinct contracts on this page. Without a catalog coverage is unknown
(`unsupported: null`). A notification needs a dispatcher even if no worker
handles that job anymore.

To publish gauges, use one reporter per namespace and metric registry:
`admin.diagnostics({ publish: true, limit: 500 })`. Filtered or continuation
pages cannot overwrite them. Inspect `effect_jobs_diagnostics_saturated`
first: if 1, every count and age is a lower bound, including any zero. Use
`effect_jobs_diagnostics_observed_at_millis` to check freshness. Failed reads
leave the last report in place. No periodic reporter starts automatically.

## Bounded cleanup

Call `admin.cleanup({ limit, after? })` from an authorized maintenance
process. A transaction inspects at most `limit` terminal roots (1–500),
and prunes at most that many idle meters. Each root and all its children
and events form a deletion unit. Cleanup must observe `now >= cleanupAt`
for every member; a child retained forever protects the entire family.
Workflow pins and pending signals protect the root. Copied results keep the
original retention timestamp. The report counts removed and retained roots.
Follow `next` until null, then start a new sweep later to revisit protected
records, leases or locks skipped by the previous sweep. A full page can
return a cursor even when the next page is empty.

Use the adapter's `cleanup` option when application data references jobs.
Configure it consistently on every installation with cleanup authority. It
runs once per eligible root in the storage transaction, after locking roots
in insertion order and that root's children by position. Lock application
references in a stable order on the same connection. Return `"retain"` to
preserve the family or `"release"` after removing expired references. Fail
the Effect to roll back the entire page, including any earlier domain writes.
Do not call external services, start new transactions or wait on timers.
Enforce referential integrity in the database, and qualify the application's
write and cleanup lock order together. Without this option cleanup assumes
there are no additional references.

## Administrative authority and replay

Install `Jobs.Admin.layer` only after authorizing the caller for the entire
namespace. A catalog, a queue filter, a run ID and the actor field are not
access controls. The application authenticates the operator, chooses the
namespace, derives a stable request key and supplies an opaque actor reference
and a non-sensitive reason. Recheck authority before replaying a response.
Use these operations for manual changes to runs, queues and triggers.
Programmatic lifecycle operations on a typed handle have no operator receipt.
Removing a statically installed trigger allows the next installation to
recreate it. Pause it for a durable suspension.

Each command reserves one namespace-local key. The command, its outcome and
any new run commit together. Retrying the identical request returns that
outcome, even after later commands or run cleanup. A change to the actor,
reason, target, action or options conflicts with the original request. Use
`revision` for decisions based on an observed run: it fences event-producing
transitions, not heartbeat renewal or eligibility updates. State, revision,
schedule and missing-target refusals are recorded after rolling back the
command savepoint. Validation failures before reservation leave no receipt.
An outer application transaction still owns its commit or rollback.

Reconcile an uncertain response with `admin.receipt(key)` in a fresh session.
Absence alone does not establish rollback. Keep the original key throughout
reconciliation. Audit records contain status projections, never the input,
result, failure value, workflow token or metadata. They are retained separately;
archive and remove them only under application policy after the required
replay and audit windows. `history(target?)` and `runs(filter?)` page by
insertion sequence; they are observations, not a transaction snapshot or a
change feed. `events(id, after?)` reads up to the revision at subscription.
`run.eventsAfter(cursor)` follows subsequent transitions until termination.

## Effect Workflow

`effect-jobs/workflow` integrates with the pinned Effect Workflow APIs.
`execute(step, job, input, options?)` uses a submission activity and a durable
deferred. Keep the workflow name, its idempotency key, the step, the job
version and the codecs stable during replay. Give each logical operation its
own step, including loop iterations. The activity derives the submission key
from its execution and step. Run the activity outside any existing transaction.
It uses the [outer commit verifier](#verifying-an-uncertain-commit) only after
a successful submission and a single unknown commit failure. A fresh read
must match the provisional run ID and exact deferred token. A replay can
confirm an existing pin because registration is the activity's only write.
This evidence cannot confirm unrelated application writes. A missing or
mismatched pin leaves the submission unconfirmed (`SubmissionFailed`).
Mixed interruptions reach Effect Workflow's activity retry policy with the
same submission key and token.

`Activity.retry` around `execute` reuses the first submission journal entry
and deferred outcome, even after cleanup. Configure handler retries to make
another attempt on the same run. Use a distinct step for a new submission.

The terminal transition and the pending signal commit together. An authorized
dispatcher with access to the matching workflow engine and storage namespace
must call `dispatch` repeatedly. Follow `next` to finish a sweep and restart
at the beginning, including after a crash. Reserve time for each call and
monitor `failed`. A send runs outside SQL. Delivery is at least once; use an
engine that durably accepts early and duplicate signals. The deferred contains
the run identity and encoded outcome. Protect the workflow journal as result
storage and keep tokens private.

Delivery acknowledgement removes the pending notification. On replay,
the step reading a recorded result keeps the workflow active through
receipt validation, release and decoding. A missing result enters the
engine's durable wait, which registers interest and checks again so that
delivery between the two reads can still wake the step. Consumption
checks the run identity and, while pinned, the stored receipt. It releases
the retention pin, including when delivery preceded the activity journal.
Replaying the release after cleanup is safe. The original termination time
determines when retention expires. The engine owns workflow history and
compensation. When interruption or a failed parallel step terminates the
workflow, each outstanding step's finalizer releases its pin and requests
cancellation. Registration of the submission and finalizer can delay
interruption. Suspension and ordinary replay preserve outstanding steps.
Use a job `deadline` for bounded waiting, and keep recovery and
dispatch running. Cancellation can race with execution. A finalizer failure,
lost signal or conflicting receipt needs reconciliation: inspect the durable
state, use `redeliver(id)` for the same pinned outcome, and reconcile with
the workflow owner before releasing abandoned work. A conflicting deferred
already accepted by the engine cannot be overwritten by redelivery.

## Cutover and recovery

**Switching from database time on the same schema:** Stop all old participants,
including producers, workers, scheduled callbacks, dispatchers and admin or
maintenance processes, before starting any with the new clock and lease rules.
Verify host synchronization and preserve the registered SQL migrations byte
for byte. This switch needs no DDL. Keep the two versions separate on rollback
as well.

**Upgrading from alpha.6:** Use separate tables.
For the npm package `0.1.0-alpha.6`, the matching worker source and lock are at
`e3b574f5dc34b5bb1d788e5499e54d60b7ce8038`. The later pre-rewrite snapshot
`ebe1ae9956c9b8f4256440cd9fea120ab1f99871` uses the same version string but
also includes optional attempt history, repeat schedules and flows. Identify
the exact deployed artifact before recovery. Keep that deployment and its
contract versions available through the recovery window. Stop the old
producers and repeat schedules, drain pending work, recover expired claims
with their original policy, and reconcile uncertain deliveries and outstanding
operator receipts. Inventory unresolved families, deferred retries, isolated
rows and unexpired keys before enabling a new producer for the same business
operations. Do not copy pending rows or resubmit them as part of deployment.
Keep old relations and domain receipts for their full retention periods.
Apply the new schema separately. A rollback must also drain the new protocol
with its matching worker; switching binaries does not transfer its leases.
For future contract changes, install readers and handlers for both versions
before switching producers; retire an old handler only after the same checks.
