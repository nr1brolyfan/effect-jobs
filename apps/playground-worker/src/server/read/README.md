# PostgreSQL read slice

This is an application-owned read-only SQL adapter for the playground
contracts, not a library admin API. `JobStoreService` only exposes worker claim,
release/finalization/reconciliation/recovery; `PostgreSqlJobs.Service` adds
producer, readiness and cleanup. None supplies a sandbox list/detail read model.
List queries never read payloads. The adapter does not write lifecycle state
or decrypt documents.

`PostgreSqlRead.layerNoDeps(mapping)` provides `JobsRead`, requiring
`ReadDatabase`, `CursorCodec` and the scenario definitions.
`NativeReadDatabase.layerNoDeps` supplies the database from the application's
Effect `SqlClient`; it creates no pool. A two-second Effect query budget bounds
response work; the pool owner must separately configure finite acquisition,
server statement/control/release timeouts and cancellation. Use SELECT-only
runtime privileges. No imports execute SQL or create keys/resources.

`CursorCodec.layer(key)` needs an application-supplied HMAC SHA-256 secret key
of at least 256 bits with sign/verify usages. Keep the same key across instances
if cursors must survive instance changes. Rotation invalidates old cursors.
Tests use an explicitly synthetic key; runtime does not generate, read or copy
keys. Canonical base64url, authenticated JSON and strict bounded Schemas reject
malformed/tampered cursors. The body is readable metadata, not confidentiality.
List cursors bind sandbox/generation, view, a SHA-256 digest of the ordered
filter entries, format version and last ID. The digest keeps the signed token
bounded even for long identifiers. Earlier list cursors with embedded filters
are checked against every requested field. Page size may change; filter/ref
changes require restarting. The app bounds IDs to 128 characters. The current
PostgreSQL producer uses UUIDs.

The query joins library jobs with application-owned associations. A single
statement checks the persisted sandbox generation/expiry with DB time and reads
the corresponding associations. Foreign/missing details both return not-found.
A reset committed before statement start revokes the old generation; a commit
racing after statement start is observed by the next reconciliation. Current
keyset reads use ascending ID under deterministic `COLLATE "C"`, with one
lookahead row, default HTTP limit 25, maximum 50. This is not a historical
snapshot: state changes can move rows into/out of a filtered page, insertions
behind the last ID can be missed until restarting, and deletions disappear.
Reconcile by replacing the active list every five seconds and after reset/hints.
`JobPage.filteredTotal` counts matching scoped rows before the keyset predicate,
using the same authority/association statement snapshot as items and global stats.
Execution filters cover state, job name, queue, last failure, update time
`[updatedFrom, updatedBefore)` in epoch milliseconds and either exact order
or a case-insensitive literal fragment of a job, order or customer ID. Search
uses only scoped IDs and associations. Problem filters apply to the retained
representative and can also match a chain root ID. `failureCounts` ranks up to
50 last codes across matching rows by count descending, then code ascending.
Global stats intentionally ignore list filters.
An empty cursor page still returns its complete matching count. The SQL casts the
count to double precision for a decoded nonnegative integer wire field (the bounded
sandbox dataset fits exactly); it is not a driver bigint string. The dashboard's
20/50 page ceiling comes from this filtered count, not global stats or visited
cursor history. Counts do not supply arbitrary random-access anchors. See
[cursor pagination](../../../../website/tests/ui/CursorPagination.md) for concurrent-arrival and bounded recovery semantics.
No result cache is used; HTTP replies use `Cache-Control: no-store`.

Detail exposes producer, persisted policy and allowlisted synthetic relations.
`JobDetailsProjection` checks the stored artifact against the registered catalog
and sandbox before returning the encoded payload. Encrypted documents stay
encrypted. Missing, invalid and unsupported artifacts get an explicit reason.
DB output is decoded with excess-property rejection, including nested relations.
Creation time comes from durable `created_at` in epoch milliseconds; legacy rows
remain null. Retained facts and provider observations are not an attempt log.
`available_at <= dbNow` denotes due Pending/RetryScheduled rows, not guaranteed
execution; `lease_expires_at <= dbNow` identifies expiry candidates for Active,
not permission to recover/write. For an Active detail, `leaseObservation` classifies
the lease at the PostgreSQL statement time (`Held` or `Expired`). It is not a
heartbeat or an operator capability. Tokens and expiry values are not exposed.

## Scope and ownership

The route owner authenticates callers and passes server-owned `access` to
`HttpRead.handle(access, request, operation)`. Parameters assert the expected
sandbox. Duplicate or unknown parameters and unsupported methods are rejected.
HTTP sanitizes defects and preserves interruption.

Associations use `(sandbox_id, generation, job_id)` as their primary key, a
globally unique job reference and allowlisted `relations` JSONB. The producer
writes the association, job and receipt in one transaction. Reset advances the
generation; old associations stay available for receipt and retention checks.
Application cleanup removes eligible references and receipts atomically.

The public demo has a 20,000-job bound. Private local sessions can retain
larger histories. Check query plans against the intended workload.

## Qualification

From the repository root, run:

```sh
bun run playground:check
bun run playground:lint
bun run vp test run apps/website/tests/ui/Reads.test.ts apps/website/tests/ui/ReadMetadata.test.ts packages/playground-contracts/tests
bun run vp fmt --check apps/playground-worker/src/server/read apps/playground-worker/src/persistence/read
bun run test:playground:native
```

See the [local playground guide](../../../../../docs/playground.md) for the
disposable PostgreSQL integration and browser checks.
