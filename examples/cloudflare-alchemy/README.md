# Worker, Hyperdrive and a Durable Object scheduler

This local Alchemy application issues an invoice and submits its delivery
through one PostgreSQL transaction. An alarm runs the consumer in a separate
invocation. The Durable Object stores the schedule. PostgreSQL owns invoices,
request receipts and all job state.

## Run the application test

Use the [pinned tools](../../docs/ci.md) on Linux with Docker and the
`postgres:16.15-alpine` image already present. From the repository root:

```sh
bun install --frozen-lockfile --ignore-scripts
bun run build
npm ci --prefix examples/cloudflare-alchemy --ignore-scripts --no-audit --no-fund
npm run --prefix examples/cloudflare-alchemy qualify
```

The local `file:` dependency is copied at install time. Repeat the build and
install after changing the library. `tests/Run.ts` creates a disposable
loopback database, an HTTP recipient and an isolated Alchemy home. It does
not use your account or database credentials. `tests/Qualification.ts` boots
the application through Alchemy's local provider, executes application-owned
DDL, makes HTTP requests, observes the database independently and destroys
the stack. The fixture injects a constraint error after submission to check
rollback. It also checks concurrent duplicate requests, tenant isolation,
an inconclusive delivery response, redirects, callback repair and connection
cleanup.

## Follow an invoice

1. [Application.ts](src/Application.ts) declares the Worker and scheduler.
   The coordinator persists a recurring repair before the request can
   modify an invoice. This example sweeps every three seconds to make missed
   notifications observable in the test. Choose an interval based on the
   acceptable delay and cost of idle checks.
2. [Issue.ts](src/Issue.ts) authenticates the principal, decodes the request,
   verifies the repair schedule and opens a fresh producer scope.
   [Database.ts](src/Database.ts) resolves the Hyperdrive binding in the
   invocation and loads the Drizzle `cloudflare:sockets` transport there.
3. [Billing.ts](src/Billing.ts) uses `Jobs.transaction` to lock a receipt
   for the authenticated request, update the invoice, submit the typed job
   and store its ID. On a lost response, present the same request ID and
   content to read that receipt. The application owns how long to keep it.
4. After the commit, the Worker nudges the coordinator. A nudge can fail.
   The recurring sweep also discovers work committed by a different producer.
5. Each callback builds a fresh worker layer for a bounded pass. Delivery
   rechecks the tenant, sends the run ID as the provider's idempotency key
   and refuses redirects. The recipient must durably bind each key to its
   request content for the full recovery window.

The stack refuses live mode. Development credentials, local HTTP, a synthetic
recipient and a loopback database with TLS disabled are specific to this
fixture. A production integration needs independent authorization, protected
connections, an approved origin and managed Hyperdrive qualification. See
the [execution contract](../../specs/execution.md) for scheduling and
uncertain commit guarantees.
