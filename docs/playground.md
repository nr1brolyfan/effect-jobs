# Local playground

The `/demo` route offers read-only inspection. To try an operator action,
start a disposable session on your machine. The
storefront uses synthetic orders and never contacts a payment or email provider.

## Start the preview

Use the [pinned tools](ci.md) and run these commands from the repository root:

```sh
bun install --frozen-lockfile --ignore-scripts
bun run workspace:prepare
bun run playground:build
bun run playground:preview
```

Open [the private sandbox](http://127.0.0.1:8787/jobs) or
[the read-only demo](http://127.0.0.1:8787/demo). The same host serves the
built documentation. Keep the server on loopback. Ctrl+C stops the workers
and discards the in-memory SQLite databases.

## Follow a run

Select a row to inspect its run ID, attempts, availability, progress and events.
Search by job name, run ID or queue, or choose a state. The browser refreshes
private views every second and public views every three seconds. **Refresh**
reads the current state immediately. A detail URL uses `?id=<run-id>` and still
requires the original session for private runs.

Try these scenarios on `/jobs`:

- **Email receipt** fails transiently, waits five seconds and succeeds on the
  second attempt with the same run ID.
- **Charge card** fails with a domain error. Choose **Retry**, review the
  duplicate-effect warning and audit reason, then confirm. The synthetic
  provider accepts the linked successor. **Previous run** returns to the
  original failure and its operator history.
- **Export orders** reports four progress updates. Pause or cancel during work
  to observe cooperative interruption. Cancellation cannot reverse an effect
  that has already happened.
- **Schedule export** waits one minute. Pause and resume the run, cancel it,
  or use **Run now** to change its availability.

An operator decision includes the observed revision. A stale decision can be
refused even if the run has returned to the same state. **Applied** confirms
the administrative change; follow the timeline for the handler outcome.
If a response is lost, use **Check receipt**. The tab keeps the exact request
in session storage across reloads. Receipt checks are read-only. An absent
receipt leaves the outcome unknown.

## Storage and access

The local server issues a host-only HttpOnly credential and a separate CSRF
cookie. Ports have distinct cookie names. POST requires a matching Origin,
JSON and, after session issuance, the matching CSRF header and cookie. The
server chooses a separate database per credential and derives the actor.
Run IDs and sandbox IDs convey no authority. Each session lasts one hour and
allows 100 mutation requests. The preview admits up to twelve private sessions.

The application installs [its SQLite schema](../apps/playground-worker/src/persistence/Setup.ts)
in a Drizzle transaction before starting each worker. A scenario launch and its
application receipt commit together through `Jobs.transaction`. Operator changes,
receipts, events and history use `Jobs.Admin`. See the [execution contract](../specs/execution.md)
for transaction, retry, retention and replay semantics.

The [Alchemy Worker](../apps/playground-worker/edge/Worker.ts) exposes only
the public dashboard and its reads. A dedicated SQLite Durable Object runs
the public catalog with Alchemy callbacks. Triggers generate sample traffic
and sweep completed runs after ten minutes. The dashboard reads up to 200
runs; the object limits reads to 600 per minute. Private sessions run only
in the Bun preview.

## Local checks

After building, run these from the repository root. The browser checks require
the pinned Playwright Chromium installation. The native test uses Linux
`timeout`, an isolated Alchemy development environment and local workerd.

```sh
bun run playground:qualify
bun run test:playground:native
bun run playground:test:ui
bun run playground:test
```

## Recover an older installation

Keep the alpha.6 worker and dependency lock at
`ebe1ae9956c9b8f4256440cd9fea120ab1f99871` available in a separate checkout.
Use that version for the registered PostgreSQL v1–v7 migrations, the v6
preflight and synthetic tenant backfill, and any pending work or receipts.
The [historical checksum tests](../apps/playground-worker/tests/operators/MigrationHistory.test.ts)
cover all seven migrations under two schema names. Follow the
[cutover and recovery procedure](../specs/execution.md#cutover-and-recovery)
before enabling new producers. Keep the original data and alarms isolated;
never copy pending rows or replay them as new playground requests.
