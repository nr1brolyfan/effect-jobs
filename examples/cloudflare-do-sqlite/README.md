# Issue an invoice and enqueue its job in one SQLite Durable Object

`Worker.mts` uses `effect-jobs/DurableObjectSqlite` with one named SQLite-backed
Durable Object. The application applies `ddl` alongside its own schema. An
invoice command uses `withTransaction` and the joined producer. A new job and
its payload are inserted before the domain invoice write. A deliberate failure
after both writes rolls back all three rows. The Worker awaits native
settlement and `storage.sync()` before replying on the success path.

A request or a native alarm runs a bounded `JobWorker.drain` with one claim and one
recovery slot. The handler writes a local recording keyed by job ID. This
example has no external delivery. External handlers need their own
idempotency strategy. The application owns scheduling and reconciliation when
the commit outcome is unknown. An application that needs reconciliation
should write its own receipt using the same transaction and stable operation
ID, then look up that receipt on a separate read when settlement is unconfirmed.
An absent receipt alone does not authorize replay.

## Daily invoice snapshot

The same object applies `repeatableDdl` and owns a daily 09:00 UTC schedule.
Call `setup()` once from a trusted deployment step, independently of wakes.
`Alarm.mts` is the only writer of the object's alarm. Before a command,
registration or wake it persists a repair wake within one minute. After work,
one SQLite query reads storage time and the next publication, pending/retry
availability and active lease expiry. A transaction can bring the alarm
forward but cannot postpone another request's earlier wake. Overdue hints
use a one-second minimum delay. The object continues checking every minute
even when idle. This example handles every job in its one queue. Failure to
persist the repair alarm blocks the write. Once the invoice is durable, a
failed fast wake logs a warning and the request returns the confirmed result.

The alarm calls `wake()` to publish up to four schedules and drain one job.
A late wake takes one current count, not a series of historical snapshots.
An optional Alchemy Cron Trigger can call the same RPC as an independent
repair path. The local stack disables cron, registers through `POST /setup`,
observes the native alarm through `GET /alarm` and repeats the wake via
`POST /tick`. It also issues a second invoice and waits for automatic delivery.
Remove the test routes and fault switches before serving traffic.

The jobs store keeps evidence of the most recent exact worker finalization
until the next state change or deletion. There is no separate receipt TTL.
A missing finalization receipt does not authorize rerunning a handler.
UPVE-2881 tracks a possible future attempt history. The example's SQL
inspection endpoint checks current rows for the smoke test.

## Run locally against the release candidate

Use Linux with user, PID and network namespaces enabled, GNU `timeout`,
`ip`, Node 24.15.0, npm 11.12.1 and Bun 1.4.2. From the repository root run:

```sh
bun install --frozen-lockfile --ignore-scripts
bun run build
bun run release:pack
ALCHEMY_TEST_DEV=true sh examples/cloudflare-do-sqlite/Run.sh \
  .toolchain/release/artifact/effect-jobs-0.1.0-alpha.6.tgz
```

The packer prints the versioned archive path and refuses to replace an existing
archive. Pass an already-built candidate directly, or set a new
`EFFECT_JOBS_ARTIFACT_DIRECTORY` when rebuilding. The launcher copies the
archive to a disposable consumer, prints its SHA-256 and installs it with
strict npm peer resolution and the locked fixture toolchain. It verifies that adding the archive
leaves the toolchain lock intact. Registry access is only needed for the
install phase. Worker and Alchemy code use strict TypeScript, including
exact optional properties and unchecked indexed access. The combined project
skips upstream declaration checks because the pinned Node, Workers and Alchemy
declarations conflict. The separate Node export check also checks the SDK's
installed declaration graph with `skipLibCheck: false`.

The runtime uses a clean environment and temporary home. The local guard
runs before setup, and Alchemy executes in a loopback-only network namespace.
The runtime has a 60-second deadline. `Qualification.mts` asserts the commit
and rollback from separate HTTP reads, checks the bounded drain and idle
result, then destroys the stack and checks that its listener closed. The
launcher removes the disposable install and local storage on exit.

## Hosted smoke before publication

The [owner release procedure](../../docs/releasing.md#commands-reserved-for-the-owner)
requires a hosted PASS for the exact candidate before publication, along with
the remaining gates and the owner's decision. The local handoff may record
matching historical evidence and remain complete with hosted status **NOT RUN**.
Using that evidence as equivalent for publication requires a separate,
explicit owner decision.

1. **Agree the Cloudflare account and stage with the owner before provisioning.**
   Record the disposable account or approved sandbox, a unique stage and
   Worker name, its private test route, who can access it, the operator and the
   cleanup deadline. Use synthetic data only. Smoke endpoints expose test
   state and deliberately fail a command, so require authenticated access
   before issuing requests. Disable public `workers.dev` and preview routes.
2. In a fresh consumer, install the exact candidate archive and use
   `Worker.mts` as the entrypoint with `Alarm.mts` beside it. Configure the `INVOICES` binding for
   `InvoiceJobs` in the same Worker, with the example's compatibility date
   and Alchemy's `Cloudflare.DurableObject<InvoiceJobs>("InvoiceJobs", { storage: "sqlite" })`
   binding as shown in `Qualification.mts`. Keep triggers disabled for the
   deterministic HTTP checks. Record the candidate
   SHA-256, Worker deployment and namespace IDs. Keep the local launcher in
   local mode. [Cloudflare class exports and migrations](https://developers.cloudflare.com/durable-objects/reference/durable-objects-migrations/),
   [workers.dev routing](https://developers.cloudflare.com/workers/configuration/routing/workers-dev/).
3. Through the agreed private route, repeat the HTTP assertions from
   `Qualification.mts`. Use a fresh stage and check that its initial
   `GET /inspect?operationId=commit` returns empty state. Post the synthetic
   invoice to `/issue` with `dropNudge: true` to simulate a failed fast wake.
   Expect `Inserted` and a warning. Check the independent read shows the invoice,
   pending job and one payload. Post a different operation ID with
   `failAfterWrites: true` and expect HTTP 409, empty invoice and job rows for
   that ID, and the same payload count. Post to `/drain` and check one claim,
   a completed job, one recording and an idle result on the next drain.
4. Run cleanup after success, failure or interruption. Remove the stage route
   and its smoke-only access policy. In the disposable stage remove the
   Worker code that exports the class, remove the binding and apply
   `state: "deleted"` to the class export. Then delete the smoke Worker and
   verify the route, deployment and namespace inventory are clear before
   closing the stage. Escalate any leftover resource to the designated
   cleanup owner. [Delete a Durable Object class](https://developers.cloudflare.com/durable-objects/reference/durable-objects-migrations/#delete-a-durable-object-class).
