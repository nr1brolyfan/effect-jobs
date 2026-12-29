# Effect patterns in effect-jobs

Start with the [execution contract](../../specs/execution.md) and the project
conventions in [`.agents/traits`](../../.agents/traits). Use the pinned Effect
version and the real jobs modules for examples.

## Composition

Keep portable service tags separate from platform constructors. Read
`Layer<Out, Error, In>` to find required inputs. For example, `Jobs.client(job)`
and `Jobs.worker(handler)` both need `Jobs.Store`. Select adapters before `Layer.provide`, merge
independent outputs with `Layer.mergeAll`, and reuse a configured Layer
reference when the same scope should share a resource. Different input
contexts alone do not create independent memoized installations.

Own pools and scoped fibers at the host boundary. Keep an invocation's SQL
lease and transaction inside that invocation. Imports must not start workers,
run migrations or acquire connections. Supply the application's Drizzle database
to `Postgres.layer(db)` or `Sqlite.layer(db)` and apply the dialect's migration
through the application migrator. For tests use `import * as TestJobs from
"effect-jobs/testing"` and share `TestJobs.layer` across client and worker.

Keep the job contract available to producers. Install `job.handle(...)` only
where the handler's services are available. Each attempt gets its own scope;
release resources before settlement. Use `Job.Current` for attempt context.
Return Effects from handlers and keep runtime execution at the host boundary.

## Errors and evidence

Decode untrusted inputs and persisted values at their boundary. Map only known
foreign failures; preserve defects, interruptions and mixed causes. Sanitize
provider errors before ending the span that owns them. Test failure and
interruption as well as success. The [observability example](Observability.ts)
is checked by `bun run check:docs:observability`; see [telemetry](../observability.md).

Distinguish staging, commit, rollback and resource release. A lost commit
reply remains unknown; releasing a connection or finding no receipt does not
authorize replay. Use the same database inside `Jobs.transaction`, then check
the outer transaction's complete `Exit`. Reconcile by durable identity from a
fresh session. See [SQL ownership](../../specs/execution.md#sql-ownership-and-failure-evidence).
