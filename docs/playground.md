# Local playground

The [browser and Worker](website-architecture.md) share routes, WebSocket schemas
and DTOs from `packages/playground-contracts`. All three workspaces are private;
`bun run playground:qualify` checks the packed library boundary. For the UI see
the [playground guide](../apps/website/src/content/docs/playground.mdx).

Try the [read-only dashboard](https://demo.effect-jobs.dev/demo) or see the hosting guides for
[Cloudflare SQLite](../apps/playground-worker/edge/README.md) and
[a VPS with PostgreSQL](../apps/playground-worker/hosting/README.md).

## Build and preview

Use the [CI toolchain](ci.md) with Docker running. From the repository root:

```sh
bun install --frozen-lockfile --ignore-scripts
node apps/playground-worker/tests/integration/Build.ts
bun run playground:preview
```

Open `http://127.0.0.1:8787/demo` or the local private `/jobs` surface.
Stop the foreground preview with Ctrl+C. Its loopback PostgreSQL instance
uses temporary storage; a new preview starts with a fresh database.

## Integration checks

After building, run `python3 apps/playground-worker/tests/integration/RunOwned.py`
for a bounded integration test. The runner creates and removes its own container.
Set `PLAYGROUND_DEADLINE` to an ISO UTC timestamp to shorten the default
15-minute window; allow at least eight minutes. See `.toolchain/integration/`
for logs and receipts. `bun run playground:check`, `bun run playground:lint`
and `bun run playground:test` run the workspace checks separately.

On Linux, use the same build directory for the browser and native host checks:

```sh
export PLAYGROUND_EVIDENCE_DIRECTORY=.toolchain/operators-qualification
node apps/playground-worker/tests/integration/Build.ts
python3 apps/playground-worker/tests/integration/BrowserRunOwned.py operators
```

Use `react`, `native-host`, `refresh`, `creation-time`, `website` or `applicability` instead of
`operators` to select another suite. `native-host --combined-private` enables the
private surface as well. `live` runs PostgreSQL repair checks, live WebSocket
qualification and the combined repair browser suite. `QUALIFICATION_BROWSER_ONLY=1`
selects just the last step. `actionable` and `demo-counter` also require the
[historical worker sources](../apps/playground-worker/src/execution/README.md#actionable-private-traffic).
Give each run its own evidence directory to retain earlier reports.
Each invocation creates a loopback-only database and verifies teardown of the
container, private configuration and child processes.

## Private operators

The private boundary defines POST `/api/jobs/operator` and POST
`/api/jobs/operator/receipt`. Strict commands bind sandbox, generation, request ID,
source ID, expected state/version and action. Use this endpoint for cancel and
retry-now. Redrive requires POST `/api/jobs/repair` with an investigation,
reason, expected resolution version and `confirmDuplicateEffects: true`.
Use POST `/api/jobs/repair/receipt` to reconcile that request. A stale resolution
version cannot create another successor. Accepted responses describe historical operator acceptance, not handler
completion. Unknown responses retain the exact command identity and permit only
read-only receipt reconciliation.

Private credential-owned sandboxes enable supported operators through the root
`JobOperators` API. Persisted demo ownership always denies mutations. The native
operator, receipt, audit, quota and lineage writes share the exact application
client transaction. No job lifecycle UPDATE is implemented in application code.

## Application integration

- Atoms owns one immutable pending command across scenario/reset/operator actions.
  Responses are guarded against revoked authority and stale selection. Accepted
  receipts trigger silent authoritative reconciliation, without fabricating rows.
- Native dialogs provide keyboard/touch confirmation, Escape dismissal and focus
  return. Redrive explains the new ID/budget and possible duplicate effects.
  Active cancellation explains that safe interruption is unavailable.
- `PostgreSqlOperatorTransactions` stages separate durable admission followed by
  one native owner transaction. Admission stores every normalized command field;
  changed-content reuse fails closed. The sandbox lock precedes scoped job locks,
  with persisted demo denial, generation/DB-time expiry checks, shared admission
  and retained-job quotas, immutable receipts/audit and restrictive lineage.
  Duplicate unresolved admissions never grant a fresh source capability.
- Command-side artifact validation checks the supported catalog, exact canonical
  bytes/projection, sandbox/generation and private export subject/tenant invariant.
  It invokes no handler/provider. The server hashes the complete scoped
  request/source tuple for a bounded deterministic new producer identity.
- `LegacyJobsV1` freezes the accepted six-state SQL generator. Tests pin exact
  v1/v2/v3 checksums for two schemas. The registrar appends explicit v4 from
  `PostgreSqlSchema.operatorMigration` and app receipt/lineage DDL. Setup remains
  application-owned; event code never migrates a database.

## Explicit local origin configuration

`LOCAL_PREVIEW` enables HTTP aliases only when its value is the exact string
`"true"`. The trusted `ORIGIN` must be a canonical HTTP localhost or 127.0.0.1
origin with a nonempty port. Both aliases are admitted at that port, while POST
and WebSocket Origin must equal the actual selected request origin. Admission is
independent in Worker, Gateway and the live DO. No Host/forwarded-header authority
or IPv6 alias is introduced.

Cookie issuance/authentication receives trusted policy context. Preview cookies
are host-only, per-port, SameSite=Strict, with an HttpOnly credential and a separate
CSRF cookie. Hosted mode defaults to exact HTTPS with Secure `__Host-` cookies.
The shared Cookies module selects names; it grants no authority by itself.
The disposable launcher sets the flag only for its HTTP mode, preserving its
strict HTTPS mode. Browser HTTP stays relative and WebSocket URLs use location.

## Job details and repair

Open a row for a quick inspection, or use `/jobs/:jobId?generation=...` and
`/demo/jobs/:jobId?generation=...` for full details. Search by job, customer or
order ID. **View jobs** on an order opens all its retained executions. Filter by
state, catalog, resolution, queue, last failure and local update dates. **Top
failures** counts the last code per matching row across all pages.
The summary counts all executions; **Needs
attention** shows unresolved chains. History and related jobs have separate
server cursors. Creation time can be unknown for legacy rows. A snapshot and a
finalized-attempt count cannot reconstruct individual calls or handler results.

The correction editor presents fields and JSON for the same draft. It compares
changed paths, checks the original contract and preserves subject, tenant, order
and sandbox identity. A plain redrive reuses the original artifact. The synthetic
document editor requires local unlock and seals the replacement before submission.
Plaintext belongs to the mounted detail session. Relock, navigation, expiry and
unmount discard it. See [UI ownership](../apps/playground/src/features/jobs/UI.md).

Private pages and every private API require trusted `LOCAL_PRIVATE="true"`.
Request Host, headers, cookies and query hints cannot enable private mode. Demo
mutation paths are denied before entering the database composition. Public data
admission waits for an actual completed synthetic encrypted job and the audited
known-failure corrected successor resolution. The original failure remains Dead.
The internal seed capability has no HTTP route.

Resolution filters use the separate problems API. Needs attention counts Open
and InProgress chains once; execution counts still include every retained job.
Problem-only tombstones render without fabricated job summaries. Both mutation
families retain an immutable registry-owned request identity after uncertainty;
only their separate exact receipt ports can reconcile it.

## Application migration setup

Apply `MigrationRegistry.migrations(schema)` in application-owned migration
transactions before persistence readiness. Historical v1-v5 generators/bytes are
preserved; v6 first applies mapped core lineage and then app repair schema.
Immediately before applying v6, execute `MigrationRegistry.preflightRepairs(schema)`
on the same client in the same transaction. It locks historical receipts and
edges against concurrent writes and rejects inconsistent observation times.
For installations already on v6 or later, run the read-only SQL returned by
`MigrationRegistry.auditRedriveTimes(schema)`. A nonzero `mismatches` count
requires investigation against independent evidence. Neither timestamp wins by
default; do not rewrite receipts or a problem's newer `updatedAt` from either.
After v6, explicitly run `MigrationRegistry.backfillSyntheticTenants(schema)`
inside the same native migration client/transaction. The hook validates exact
catalog, canonical payload/projection and existing scope/actor/order before
retaining tenant authority. Invalid/missing source artifacts cannot supply it;
correction safely refuses when neither a valid old artifact nor authoritative
retained tenant exists. New private and trusted encrypted seed associations write
validated tenant directly.

The migration hook is setup code, never a request/event migration. No imports
create pools, start workers or run DDL. The native repair adapter and core persistence
must share the exact scoped SqlClient used by `Event.run`.

See the [operator contract](../specs/operator-contract.md) for lineage and repair semantics.

## Repair invariants

- Bind each command to the server-authorized sandbox, generation, actor and
  immutable request identity. Check local-private access before opening a database
  connection. Reject stale generations and conflicting replays.
- Keep operator and repair receipts separate. Stage application and job changes
  on the same connection. Never issue a second command to resolve an unknown
  outcome: look up its exact receipt and retain the original input while uncertain.
- Use the persisted lineage for related jobs and correction eligibility. Do not
  turn a failed predecessor into a success. Page and count distinct problem
  chains separately from job attempts. Retain tombstones for missing evidence.
- Decrypt only inside the payload view, clear keys when it closes, and keep
  secrets out of URLs, logs, receipts, DOM attributes and live notifications.
  Public examples use synthetic data and expose no repair or seed capability.

See the [command implementation](../apps/playground-worker/src/server/commands/README.md)
and [read projections](../apps/playground-worker/src/server/read/README.md).
