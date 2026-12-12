# Effect patterns in effect-jobs

Start with the [core contract](../../specs/core-contract.md) and the project
conventions in [`.agents/traits`](../../.agents/traits). Use the pinned Effect
version and the real jobs modules for examples.

## Composition

Keep portable service tags separate from platform constructors. An open
`layerNoDeps` supplies no dependency Layers; its `Layer<Out, Error, In>` still
states the required inputs. Select adapters before `Layer.provide`, merge
independent outputs with `Layer.mergeAll`, and reuse a configured Layer
reference when the same scope should share a resource. Different input
contexts alone do not create independent memoized installations.

Own pools and scoped fibers at the host boundary. Keep an invocation's SQL
lease and transaction inside that invocation. Imports must not start workers,
run migrations or acquire connections. See the [PostgreSQL examples](../../apps/website/examples/docs/).

## Errors and evidence

Decode untrusted inputs and persisted values at their boundary. Map only known
foreign failures; preserve defects, interruptions and mixed causes. Sanitize
provider errors before ending the span that owns them. Test failure and
interruption as well as success. The [observability example](Observability.ts)
is checked by `bun run check:docs:observability`; see [telemetry](../observability.md).

Distinguish staging, commit, rollback and resource release. A lost commit
reply remains unknown; releasing a connection or finding no receipt does not
authorize replay. Use the exact operation identity for reconciliation.
See the [transaction contract](../../specs/postgresql-jobs.md).
