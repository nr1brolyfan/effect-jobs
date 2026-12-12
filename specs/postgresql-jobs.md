# PostgreSQL persistence — qualification and integration

PR #6 was integrated at `0525adda1384788124b273ea5ee8eac17c40413a` after its
completed original review set. The phase-B integration-blocked statements and
receipts below describe their historical snapshots. Current Drizzle dependency
compatibility qualification is recorded separately in
[drizzle-compatibility.md](./drizzle-compatibility.md); it preserves those receipts
and does not restart their review or qualify arbitrary transaction adapters.

## Public module boundaries

The five public `effect-jobs/PostgreSql*` subpaths resolve to modules under
`src/postgresql/` (emitted as `dist/postgresql/`). Private implementation files
live in `src/postgresql/internal/`; these paths are not public deep exports.

- `PostgreSqlJobs`: `make(options)` / `layerNoDeps(options)` produce
  `PostgreSqlJobs` and require `PostgreSqlApplication`. The value exposes an
  explicit `ready` Effect, the generic `store`, optional separately selected
  `cleanup`, optional [attempt history](./postgresql-attempt-history.md), read-only `schedule`, `joinTransaction(handle, callback)` and
  `withTransaction(callback)`. The Layer also provides the configured portable
  `JobStorage` and `JobSchedule`, plus producer/operator services.
- `PostgreSqlTransaction`: the trusted application-adapter extension contract,
  exact-connection `TransactionQuery`, and sanitized persistence errors. This is **not**
  a structural query-only transaction constructor or a supplied transaction engine.
- `PostgreSqlSchema`: validated storage mapping and explicit application migration
  DDL. Runtime never invokes that DDL or creates a schema.
- `PostgreSqlDrizzleSchema`: optional, migration-only Drizzle declarations.
  Neither core nor the PostgreSQL runtime imports Drizzle. These declarations do
  **not** qualify a Drizzle transaction adapter.

### Readiness

Readiness performs explicit, bounded checks on the configured relations,
including column access, selected column definitions, keys, cascade and indexes.
Confirmed mismatches include a fixed `readiness.reason` and `readiness.check`
on `PostgreSqlFailure`. Failed queries or transaction controls retain their
adapter error. Readiness does not scan retained policies or payloads.

Check local handler and queue setup separately. Deployment must connect producers
and workers to the intended database and mapping, check declared route coverage
([D25](https://github.com/nr1brolyfan/effect-jobs/issues/55)), and separately verify
retained policy compatibility when raising the worker reserve
([D06](https://github.com/nr1brolyfan/effect-jobs/issues/36)).

### Read-only wake observations

`JobSchedule.observe(api, queue, { limit })` uses the same `JobApi` catalog as the
worker, including future jobs from any group in that catalog. Use
`JobSchedule.observe(group, queue, { limit })` for single-group reads.
Both forms use the configured observation service without requiring handlers
or a worker. PostgreSQL exposes its native-error
port as `jobs.schedule`; `JobSchedule.layer(jobs.schedule)` captures it for
portable callers. `PostgreSqlJobs.layerNoDeps` already provides that service.

One SELECT observes a materialized PostgreSQL-time sample, the queue's bounded
Pending/RetryScheduled head ordered by availability/ID, and its earliest Active
lease. No payload bytes, producer IDs or lease tokens are selected, and there is no
row locking or lifecycle write. Requests allow 1–500 sampled pending rows and at
most 500 supported queue/kind/version entries; one lookahead row detects saturation.
Contract filtering applies within that head, so `nextAvailableAt: null` with
`saturated: true` is inconclusive, not proof no supported work exists. Recovery
includes all Active contracts in the selected queue, matching drain recovery.

`observedAt`, `nextAvailableAt` and `nextRecoveryAt` are bounded epoch milliseconds.
Past timestamps are already due. Derive relative delays from the observed database
time, not the host clock. Hints can immediately become stale; applications retain
finite repair wakeups, authorization/activation checks and one explicit alarm owner.
The row limit bounds returned metadata, not total PostgreSQL query work; qualified
adapter acquisition/statement/operation/release deadlines bound latency. Ambient
transactions are rejected through the same owned-operation guard as worker reads.

Construction performs no SQL, readiness, DDL, pool allocation/closing, worker
startup or maintenance. Applications invoke readiness/maintenance and explicitly
compose workers. Ordinary caller Effect value/error/environment/interruption
channels pass through the callback bridge. Enqueue results are provisional until
the application owner commits.

The root package now registers these four exports and the optional exact Drizzle
peer. Shared registrars remain coordinator-owned. Their earlier missing state
in the historical receipts below is not the current package configuration.

## Explicit application adapter contract

`PostgreSqlApplication` contains `validate`, `withTransaction` and
`ownedTransaction`. An implementation must prove source identity, private handle
registration, exact active connection and invocation lifetime before returning a
query capability. DSN equality and the presence of a query method prove nothing.
Queries sharing a transaction are sequenced. Revalidate lifetime before each
query; never silently borrow another connection for a joined handle.

`withTransaction` delegates join-or-establish to the application manager. A joined
producer does no BEGIN/savepoint/COMMIT/ROLLBACK, business replay or independent
reconciliation. The internal capability factory invalidates jobs capabilities on
all callback exit channels; it is not publicly exported.

Worker/cleanup operations use `ownedTransaction`, whose success must mean its
durable commit was acknowledged. It must reject any ambient transaction rather
than report provisional joined mutations as committed. The application owns
acquisition, rollback, connection destruction/release and finite control/query
timeouts. Uncertain COMMIT or response delivery is `PostgreSqlFailure` with
`commitKnowledge: "Unknown"`; never automatically replay the callback. Adapter
failures must not contain SQL, parameters, DSNs or provider Causes.

The phase-B fixture adapts the retained concrete `pg@8.23.0` application manager.
It reads that manager's actual ambient handle for the owned-operation guard.
The phase-A receipt remains evidence for its historical snapshot only; phase A
was not rerun for confirmation. Phase B qualified the new guard and the final
fixture-manager delta rejecting a COMMIT command tag of ROLLBACK on real PG.
No auth, Effect SQL or Drizzle transaction adapter is claimed.

READ COMMITTED is required for producer conflict comparison: the statement after
`INSERT ... ON CONFLICT DO NOTHING` must see the committed winner. A concurrent
cleanup may remove old evidence; that is conservatively an integrity conflict,
not permission to recreate a missing row within the same business operation.

## Public names and physical storage

Public catalog/definition/handler metadata uses `name`, mapped explicitly to
physical `jobs.kind`. Drizzle uses `name: text("kind").notNull()` including extra
index access as `jobs.name`. DDL, required indexes/constraints, readiness and
existing rows/payloads are unchanged; no migration or rewrite is needed.

## Storage and producer semantics

Names are bounded, validated lowercase PostgreSQL identifiers. Defaults are
`public.jobs` and `public.job_payloads`; namespace and relation names are
configurable, arbitrary column remapping is not. Applications create their
namespace, generate/run migrations, own privileges, and own pool lifetime.

`jobs` persists generated ID, producer tuple, queue/kind/version, complete first
policy, optional initial availability, mutable lifecycle and lease/fencing fields.
`job_payloads` persists immutable format version, payload and canonical semantic
projection with a primary-key foreign key and ON DELETE CASCADE. Persistence lifecycle
writes never rewrite payload, catalog, producer or first policy/initial envelope.
PK, global producer tuple UNIQUE and unique live lease tokens are structural
requirements. Due, expiry and terminal-cleanup partial indexes are provided.
Index names retain a bounded hash of the full configured table name to avoid
PostgreSQL truncating away its distinguishing suffix.

IDs are generated only by the library. A semantic duplicate compares kind/version,
payload format and canonical projection bytes, including protected fingerprints;
it returns the first ID without changing queue routing, policy, availability or randomized
ciphertext. Changed content is `JobIntegrityConflict`. A genuine same-connection
PostgreSQL error additionally aborts the producer transaction, so catching that
typed error cannot commit preceding domain writes. An application manager must
also classify a COMMIT command tag of ROLLBACK as a NotCommitted failure rather
than advertise successful business commit. The final fixture regression passed
both durable rollback and that response classification on Node and Bun.

Creation time (`created_at`, Unix epoch milliseconds) reuses the genuine server-time
sample taken for initial insertion. It is immutable across duplicate production and
all lifecycle operations. Each redrive/corrected successor gets its own insertion
sample. This is an insertion-time observation, not a commit-time guarantee.
`JobSnapshot.createdAt` exposes `number | null`; omission remains permitted for
older custom snapshot producers. All PostgreSQL snapshots include the field.

Fresh SQL and optional Drizzle schemas declare nullable bigint with no default.
Existing installations explicitly run `creationTimeMigration(mapping)` once in
their application migration transaction. It adds the column without modifying
populated rows: historical creation times remain unknown (`null`). Readiness
rejects a missing column, wrong type, NOT NULL or a default that could fabricate
historical creation metadata. The playground registers this as additive v7,
preserving v1–v6 migration bytes and checksums.

Omitted availability uses a genuine server-time sample. Supplied availability
is persisted separately as the immutable initial envelope field. Due eligibility
uses `available_at <= dbNow`; rescheduled availability is lifecycle state.

## Lifecycle, unknown outcomes and cleanup

The store delegates plans to the existing validated `JobLifecycle` functions;
SQL locks the parent before owned transitions and commits the complete plan.
Claims filter the caller's registered queue/kind/version tuples and use
`FOR UPDATE OF j SKIP LOCKED`. Claims and recovery have finite row bounds and no
handler invocation. Fixed leases are never renewed; attempts and stalls preserve
the accepted existing protocol. Finalization compares the exact frozen pre-write
snapshot as well as token/version/expiry. Inputs are copied before async work.

One DB-time snapshot governs each transition; owned writes sample after locking
the row. Claims sample before non-waiting SKIP LOCKED selection and perform one
post-commit DB-time check before exposing a usable lease. A response consuming its
reserve returns Unknown for original-token reconciliation, not a second claim.
Configured response budget is positive and must agree with the worker's budget.

Claim/release/finalization uncertain commits return tagged Unknown. Reconciliation
reads the original token or exact finalization evidence once; it neither invokes
handlers nor replays writes. The existing worker owns its bounded reconciliation
policy. The number-only recovery/cleanup core ports cannot express an Unknown
count: they fail with explicit Unknown commit knowledge, never fabricate zero or
retry internally. Applications must not blindly replay these maintenance calls.

A matching snapshot cannot distinguish `Dead` from an exhausted `Retry`, or
different retry bounds and jitter samples. Without an exact receipt those
commands reconcile to `Unknown` even if their computed row matches. Linked
terminal writes additionally verify the membership receipt and result bytes.
Optional attempt history is never a receipt. Only the unchanged, still-live
pre-write ownership permits one identical finalization retry.

On `Backoff`, `recovered` counts only acknowledged batches, even when `claimed`
is zero. Optional `commitKnowledge` describes the failed recovery batch only.
Timeout leaves its effect unknown. Polling backs off before a fresh fenced scan.

Malformed snapshot rows are isolated in a bounded locked operation, never repaired
into an executable payload. Encoded artifacts remain untrusted until the worker's
existing structure/codec checks; malformed payloads can be fenced to Isolated.
A valid stored policy with insufficient reserve fails with `JobPolicyIncompatible`
and stays unchanged. The worker reports claim backoff and observes the available
and required reserve in milliseconds without recording job identifiers or
payloads. If the same row remains the first eligible claim, another claim can
select it again and delay compatible jobs behind it. This failure grants no
authority to isolate, delete, or rewrite the job's persisted policy. See
[D06](https://github.com/nr1brolyfan/effect-jobs/issues/36) for the diagnostic and
budget rollout decision.

`cleanup_at` is a derived scheduling index, not a generic retention hold. Confirmed
Completed/Dead transitions derive it from their persisted policy; Forever or
unrepresentable expiry has no automatic cleanup timestamp. Cleanup selects a
bounded due terminal batch, validates policy/snapshot again under the parent lock,
and deletes only eligible parents (payloads cascade). Pending/Active/Isolated are
never candidates. Domain references still require an application-selected cleanup
adapter; this generic port is neither installed nor executed automatically.

Readiness is explicit, bounded introspection of only the configured relations:
required columns, PK/UNIQUE/FK/cascade and valid partial indexes. It does not run
DDL or claim to audit every application migration/data constraint. The readiness
correction passed the recovered-resource phase-B runs on both runtimes.

### Optional response budget rollout check

When raising the response budget, first deploy a producer policy whose lease
reserves enough time for the proposed budget. Keep the current worker budget in
that deployment. Once old producers can no longer write incompatible policies,
run the following check manually or as a CI step before the second deployment,
which raises the budget.

Use `psql -v ON_ERROR_STOP=1` with an application-owned read-only connection that
can see **all** relevant rows in the primary database. Edit the proposed budget,
table name, and supported queue/kind/version tuples for the deployment. Run a
complete check for every affected table and worker catalog with its corresponding
budget. Scheduled, retrying and Active rows can still require a future claim.
A nonzero exit or an incomplete check blocks the increase. Recheck if the
catalog changes or any writer can still introduce an incompatible policy.

<!-- response-budget-preflight -->
```sql
BEGIN READ ONLY;
SET LOCAL row_security = off;
DO $preflight$
DECLARE
  required_millis constant bigint := 500;
  incompatible bigint;
BEGIN
  SELECT count(*) INTO incompatible
  FROM jobs_fixture.tasks AS j
  JOIN (VALUES ('billing', 'invoice.generate', 1)) AS supported(queue, kind, version)
    USING (queue, kind, version)
  WHERE j.state IN ('Pending', 'RetryScheduled', 'Active')
    AND CASE
      WHEN jsonb_typeof(j.policy->'leaseDurationMillis') = 'number'
       AND jsonb_typeof(j.policy->'attemptTimeoutMillis') = 'number'
      THEN (j.policy->>'leaseDurationMillis')::numeric
         - (j.policy->>'attemptTimeoutMillis')::numeric < required_millis
      ELSE true
    END;

  IF incompatible > 0 THEN
    RAISE EXCEPTION 'Response budget preflight blocked by % outstanding job(s)', incompatible;
  END IF;
END
$preflight$;
COMMIT;
```

The check reports a count without job identifiers or payloads. An empty result
from a limited scan, a replica with unknown lag, or a role with incomplete row
visibility cannot establish compatibility.

## Connection and transaction checks

Run `bun run test:postgresql:matrix all` with Docker. The
[`d6-pg` fixture](../tests/qualification/d6-pg/) verifies exact connection
identity, transaction authority, rollback and lost acknowledgements on Node
and Bun. Its fixture-specific guarantees do not qualify arbitrary drivers.

## Concrete contract and Layer composition

`ApplicationTransactions.source(pool)` captures a concrete `pg.Pool`. The
application owns its configuration, readiness, migrations and closing. Source
identity is object identity, not DSN equality, nor even Pool equality. A second
source wrapping the same Pool is foreign.

`ApplicationTransactions.transaction(source, callback)` is an application-owned
manager, not library code. It acquires one PoolClient, establishes BEGIN, and
registers a frozen handle in a private WeakMap. The registration binds source,
exact client, and active invocation lifetime. Its query closure can only use that
client; expired handles cannot query. Queries are sequenced by the caller.
Acquisition and controls are bounded by the application's pg timeouts. The
interruptible callback runs inside an uninterruptible acquire/control/release
boundary. The application manager rolls back failed, defective or interrupted
callbacks and owns commit/release. Failed/uncertain connections are destroyed
rather than reused. It never replays the business operation.

`PgBridge.ApplicationSource` is a Context service; `PgBridge.layerNoDeps` produces
`JobTransactions` and requires that service. Application composition is:

```ts
const integrationLayer = PgBridge.layerNoDeps.pipe(
  Layer.provide(Layer.succeed(PgBridge.ApplicationSource, applicationSource))
)
```

Construction is pure: zero pool borrows, workers, DDL or pool shutdown. A Layer
captures only the source/manager integration, never an invocation-lifetime handle.

`JobTransactions.join(handle, callback)` first checks the private manager
registration, exact source identity and active lifetime. Query-only objects,
foreign sources and inactive handles fail with `InvalidHandle`; no fallback
connection is borrowed. After validation, it calls the existing internal
`withJoinedTransaction` capability factory. The callback receives a fresh
`JobsTransaction`; producer enqueue uses that capability and the real
`PreparedJob`/codec seam. Callback exit invalidates it on success, typed failure,
defect and interruption. Nested callback lifetimes are independent. A capability
cannot be kept in an application-lifetime Layer. This is correctness for trusted
application code, not a sandbox or cryptographic authorization boundary.

`JobTransactions.withTransaction(callback)` delegates to the application
manager's `withTransaction`: a compatible active handle joins, an absent handle
establishes a transaction, and an incompatible active source is rejected. Joining
performs no BEGIN/savepoint, borrow, independent commit, replay or reconciliation.
The manager, not the bridge, decides whether establishment is needed. Callback
success is provisional until the outer owner commits. Values, typed errors,
defects, interruption and ordinary Context requirements remain caller-owned.

The internal capability constructor remains internal; the prototype is not a
public arbitrary-query adapter API. A future auth adapter must explicitly obtain
its actual source-bound active handle from the owning executor and prove this
same contract before claiming support. Merely supplying its public `query`
service or calling a nested SQL `withTransaction` is insufficient.
