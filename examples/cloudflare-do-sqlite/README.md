# Deliver an invoice from a SQLite Durable Object

`Worker.mts` defines one Alchemy Worker and a named `billing` object. The
object creates a Drizzle database with its full storage, applies
`Sqlite.migration` and the application's tables in one transaction, then
registers a bounded worker with `AlchemyJobs.durableObject`. Alchemy owns
the alarm. Each callback claims at most one run.

- `POST /invoices/42` submits `DeliverInvoice` and records the run ID on the
  invoice inside `Jobs.transaction`. The invoice ID supplies a stable key.
- `GET /invoices/42` reads the receipt, run status, successful result and
  delivery records. It returns `null` for an unknown invoice.

The handler records a local delivery keyed by run ID. External recipients
need their own idempotency strategy because a handler can run again. Keep
the run and its deduplication evidence as long as invoices depend on them.
These routes use synthetic data and have no authentication. Keep them local.

## Run locally

Use Linux with user, PID and network namespaces enabled, `ip`, GNU `timeout`,
Node 24.15.0, npm 11.12.1 and Bun 1.4.2. From the repository root, pass the
local package archive to the launcher:

```sh
ALCHEMY_TEST_DEV=true sh examples/cloudflare-do-sqlite/Run.sh /path/to/effect-jobs-0.1.0-alpha.7.tgz
```

The launcher verifies the archive against the temporary npm lock, checks
that adding it preserves the pinned dependencies, and runs strict TypeScript
in a disposable consumer. Installation requires access to the locked packages.
Alchemy runs with only loopback networking and a fresh home and storage.

`Qualification.mts` discards the first submission response except for a test
digest. It recovers the run ID by reading the invoice, waits for automatic
delivery, and checks that two concurrent duplicate submissions return that
same ID. The test destroys the local stack and checks that its listener closed.

For the broader source checks, including rollback, lease recovery and alarm
repair, run `ALCHEMY_TEST_DEV=true bash scripts/qualify-do-sqlite-local.sh`.
