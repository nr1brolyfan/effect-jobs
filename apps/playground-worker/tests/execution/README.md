# Executor qualification

From the repository root with the [pinned tools](../../../../docs/ci.md):

```sh
bun install --frozen-lockfile --ignore-scripts
bun run workspace:prepare
node apps/playground-worker/tests/execution/Run.ts
```

The runner installs `EFFECT_JOBS_ARCHIVE` or a fresh tarball outside the checkout.
It checks dist bytes/inventory, emits strict TypeScript declarations for the app
and both probes, and bundles the native Durable Object for local workerd.
It records source, archive, lock, host and worker hashes under a fresh
`.toolchain/executor-evidence/run-*` or `EXECUTOR_EVIDENCE` directory.
Each build subprocess has a 10-minute limit. Test inputs
must remain stable throughout the run. The PG runner defaults to a ten-minute
window. `EXECUTOR_DEADLINE` can supply an ISO timestamp with a time zone;
at least five minutes must remain before resource acquisition.

The runner creates at most one uniquely task-owned `postgres:16.15-alpine` container
pinned to digest `721873c34ceb9f8d8fc265984940dc982404c105f19ad51be9fdc5970a6080ea`,
loopback-only with tmpfs. Pull this exact image first if absent.
It generates private credentials in a mode-0600 file,
never logs them, and removes the exact container ID/config in foreground finally
on success or failure. No existing DB/container/volume/.env is used. Each actual
runtime gate is capped at 150 seconds. Test code uses only isolated schema DDL
and app fixtures; executor code never updates library lifecycle or deletes jobs.

Node 24.15.0 and Bun 1.4.2 each execute the executor and Cloudflare PostgreSQL
probes in separate processes and schemas. Node also runs each program
inside a native Durable Object using Miniflare 5.20261006.1-alpha,
workerd 1.20261006.1, nodejs_compat and the qualified Hyperdrive connection path.
Assertions cover six handlers, private payloads, delayed/retry/recovery, provider
response loss and durable dedup races, reset/CAS/late writes, quota races, global
unattended retirement/resumed viewers, first-admission unknowns, interruption and
zero remaining driver sessions after Scope exit. Native alarm set/delete is
qualified; automatic scheduled alarm execution and hosted CF are NotTested.

The Cloudflare probe checks same-transaction identity, commit/rollback,
concurrent deduplication, delayed and retry eligibility, lease expiry and
interruption. Each workerd run must complete the same checks as its Node host.
The Miniflare host is typechecked by `bun run playground:check`; Miniflare's
private declaration dependencies stay outside the strict consumer compilation.

## Frozen uncommitted qualification

The current runners qualify the actual sorted input SHA256 map, including
untracked source. `QUALIFICATION_BASELINE_MANIFEST` records the exact frozen
baseline manifest hash and per-file delta. They compare input bytes before and
after qualification and run mutation/addition/deletion rejection controls.
The repository HEAD is context only; no index tree represents these bytes and
no commit is required. Packed dist byte equality remains mandatory.

The runtime setup applies the actual registered application migrations and supplies
the producer required by authority starter jobs. Six-command-job assertions remain
scoped to their returned IDs, independent of the application's starter traffic.
The runner removes its consumer after all runtime attempts. A failed runtime,
input mutation or failed cleanup makes the runner exit nonzero.
