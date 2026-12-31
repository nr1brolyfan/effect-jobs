# PostgreSQL storage — 0.2.0

Use `import * as Postgres from "effect-jobs/postgres"`. Follow the
[Drizzle binding contract](drizzle-compatibility.md) and
[execution contract](execution.md). For an existing alpha.6 deployment use
its [PostgreSQL contract](https://github.com/nr1brolyfan/effect-jobs/blob/e3b574f5dc34b5bb1d788e5499e54d60b7ce8038/specs/postgresql-jobs.md)
and [cutover procedure](execution.md#cutover-and-recovery).

## Schema and ownership

Register `Postgres.migration` in order with the application migrator.
Preserve applied statements byte for byte and append future revisions.
The [DDL](../src/drizzle/Migration.ts) and [table declarations](../src/drizzle/PostgresTables.ts)
use unqualified names. Configure a trusted, consistent search path for the
migrator and every pooled session. `Postgres.layer(db, { namespace })`
selects a logical `space` (default `default`) inside those relations.
Apply DDL once per physical schema, independently of namespace count.
Runtime construction performs no schema install or repair.

The first 23 statements remain byte-stable. Apply the PostgreSQL index
revision after them, including on installations with pending work. Plan for
the write locks taken by `CREATE INDEX`. A routing page advances by insertion
sequence within a namespace. The next wake can instead come from the oldest
unrouted creation time or the earliest eligible availability across priorities.
Keep those three access paths separate from priority-ordered dispatch.
Filter by supported contracts and all relevant eligibility gates before
limiting the result. Clock changes can put creation times out of sequence.

| Relation | Invariant |
| --- | --- |
| `ej_clock` | Retained with its seed row in the immutable migration. Runtime queries do not use it. |
| `ej_runs` | Insertion sequence, unique `(space, id)`, unique `(space, name, version, dedup)` and unique `(space, parent_id, position)`. Unkeyed runs use null dedup. Payload and projection remain unchanged through transitions. |
| `ej_events` | One [event](postgresql-attempt-history.md) per run revision. Child and event foreign keys cascade on run deletion. |
| `ej_queues` | Presence of a namespace and queue pair pauses new allocation. |
| `ej_meters` | Shared concurrency usage and rate accounting, with idle pruning times. |
| `ej_requirements` | Frozen concurrency limits for each routed run. Written with routing and deleted with the run. |
| `ej_triggers` | Definition, occurrence cursor, pause and due time per trigger ID. |
| `ej_signals` | Outstanding workflow notification referencing a retained run. |
| `ej_operations` | Unique namespace-local command reservation and self-contained receipt, independent of run deletion. |

The [adapter](../src/Postgres.ts) maps queryable columns and a versioned
`details` document. [Wire decoding](../src/drizzle/Wire.ts) checks duplicated
owner and generation, schedule fields and event and receipt identities.
Investigate decoding errors with the matching reader. Avoid manual edits to
lease columns, counters, documents or event cursors.

## Conditional writes and contention

1. Submission samples the [invocation's Effect Clock](execution.md#clocks)
   and prepares input inside the transaction.
   `INSERT ... ON CONFLICT DO NOTHING ... RETURNING` arbitrates concurrent
   writes. A keyed loser locks the winner and compares its projection and
   workflow binding. Missing evidence after a conflict is a storage error.
   A duplicate never resets the run. The first insert and first event commit
   together with joined application writes.
2. A worker scans supported contracts, persists routing and obtains candidate
   tickets. Each nonlocking page for routing, dispatch or recovery uses one
   SELECT in its own implicit PostgreSQL transaction. An active transaction
   is rejected before the read. Candidate and availability queries guard
   parent, trigger and FIFO lookups with the corresponding nullable key on
   the run. A child still checks its parent's replacement status even when
   the child itself has no trigger. An anti-join excludes runs for which any
   required concurrency meter is full before applying the candidate page
   limit. Lease and deadline recovery
   remain eligible. Routing and claim may use the ticket's immutable parent
   identity to determine lock order. Both must reread the run under lock and
   reject a mismatched parent. Tickets grant no authority. [Claim](../src/storage/Claims.ts)
   locks parent before child where applicable, using `FOR UPDATE SKIP LOCKED`.
   It checks revision, readiness, time, queue pause, parent and ordering
   constraints before [allocation](../src/storage/Limits.ts). Meters lock
   by sorted ID. The worker samples time after acquiring them and rechecks
   every limit. Charging all limits, advancing generation and attempt,
   recording the lease and appending `Claimed` share one commit.
3. The handler executes after commit without holding the claim transaction.
   After decoding input the executor checks ownership, lease freshness and
   deadline before invoking user code. [Owned writes](../src/storage/Settlement.ts)
   lock and verify the current attempt. Settlement uses the immutable parent
   identity returned by the claim for parent-first locking and rejects
   a mismatch on the locked row. The [SQL predicate](../src/drizzle/Predicates.ts)
   checks space, ID, revision, state, generation and owner. An expired lease
   permits recovery; the current attempt can still renew, report progress
   or settle until a committed transition ends its claim.
   A stale writer cannot release another generation's permits.
   Settlement, concurrency release, family accounting and any terminal
   notification commit together.
4. Recovery scans expired leases and elapsed deadlines, then rechecks each
   locked candidate in its own transaction. Contended rows can be skipped.
   Continue polling even after an empty pass. Candidate order and row
   skipping give no global FIFO or starvation guarantee. Check index plans
   under representative queue depth, retained history and key contention.

## Unknown outcomes

Inspect the complete transaction `Exit`. Connection loss can suppress
rollback or replace a body failure with a control failure. The adapter
preserves application failures and interruptions alongside
`StorageError` with outcome `Unknown` when control is uncertain. A missing
commit callback, timeout or dropped connection cannot certify rollback.

Use a fresh session to check one durable identity unique to the write.
With [outer transaction verification](execution.md#verifying-an-uncertain-commit),
`run.exists` can confirm the whole commit for an `Inserted` run. If a
submission can return `Existing`, use a unique business receipt. Retry
transient read failures within a budget. Keep a stable operation ID for
recovery after a process restart. For operator commands use the [request key](operator-contract.md).
For a lost settlement read the current state and event history, then let
fenced recovery handle outstanding leases. Reconcile provider effects
separately. Never replay a business transaction solely on transport failure.

## Retention

Follow [bounded cleanup](execution.md#bounded-cleanup). Protect domain
receipts with structural references and the store `cleanup` option. Lock
roots in insertion order, children by position, then domain references in a
stable order. Use the same session for reference checks and deletion.
Coordinate this order with domain writers. A failing hook rolls back the
page. Revisit skipped locks and retained roots in subsequent sweeps.

## Runtime gates

Use disposable local PostgreSQL resources only:

```sh
bun run test:postgresql:node
bun run test:postgresql:bun
bun run test:postgresql:crash
```

The [PostgreSQL fixture](../tests/runtime/Postgres.runtime.ts) checks session
and transaction identity, independent visibility, contention, rollback and
[lost commit responses](../tests/runtime/CommitLoss.ts). The
[shared suite](../tests/runtime/Storage.ts) covers competing submissions,
ownership, trigger cursors, families, maintenance and workflow delivery.
Process crash recovery needs its own gate. These checks do not establish
failover, managed pooler behavior or production throughput.
