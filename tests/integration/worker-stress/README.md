# PostgreSQL process stress

Run this opt-in Vitest suite from the repository root with the
[pinned toolchain](../../../docs/ci.md), installed dependencies and a local
Docker daemon with `postgres:16.15-alpine` available:

```sh
node node_modules/vitest/vitest.mjs run --config tests/integration/worker-stress/vitest.config.ts
```

Set `EJ_STRESS_SEED` to an integer (default `20`) to replay the selection
of three workers to kill. The seed fixes the worker slots. PostgreSQL and
the OS determine which worker wins each key and how claims interleave.

1. Eight Node processes submit the same eight keys. A table lock holds
   the first insert until `pg_locks` shows eight waiting sessions.
2. Each process takes one claim. A simulated provider records every
   request and inserts one ledger entry per business key in a separate
   transaction on its own pool. All handlers wait after commit, keeping
   their leases alive. The parent sends `SIGKILL` to the selected workers,
   verifies their exits and outstanding claims, and starts three new Node
   processes. Each replacement must recover a claim and repeat its
   request before the parent allows settlement.
3. The eight live processes submit the same 64 additional keys. The parent
   cancels eight runs before releasing the workers to drain. Eight other
   runs fail transiently on the first attempt, before provider contact.
4. After the workers exit successfully, the parent reads the database and
   checks each key, run ID, outcome, lease, event sequence and provider
   record. Expected totals: 576 submissions, 72 runs, 75 claims, 3 lease
   recoveries, 8 retries, 8 cancellations, 67 requests and 64 deliveries.
   One cleanup page removes the 64 successful runs and their events,
   preserving the cancelled runs, their events and the provider ledger.

Readiness checks poll committed evidence with 30-second limits. The
workload has a 90-second deadline. Scoped finalizers stop remaining
children and remove the disposable loopback database. No external URL
or provider credentials are needed. This exercise covers process loss
with a live PostgreSQL server; database failover and sustained throughput
are outside its scope.
