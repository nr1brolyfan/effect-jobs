# Skill review status

Inventory baseline: `90b3acdb3bb67c5ff11c6b858dfb0f34479368e0` (566 tracked `.ts` files).

```sh
git ls-files --cached --deduplicate -z -- '*.ts'
```

The inventory includes tests, examples, tooling, and any tracked `.d.ts` files.
Assess the three skills independently, using library guidance for the package and
application guidance for application entrypoints.

- **Pending** — assessment has not started or evidence is incomplete.
- **Aligned** — reviewed; no change needed.
- **Needs work** — reviewed; a concrete change is needed.
- **Fixed** — the change was made and the relevant behavior was verified.
- **N/A** — the skill does not apply to this file.

Use **Notes** for findings, verification references, or why a skill does not
apply. Preserve existing assessments when refreshing the inventory; start new
files as **Pending** and revisit assessments invalidated by later changes.

## Review slices

Each file belongs to one slice. The amounts below count bytes in assigned files,
not model tokens or supporting reads. The largest slice is below 180 kB so the
agent can read the relevant contracts and follow callers. Long single-file
suites should be read in chunks. Read outside the assigned paths only for
context; report shared findings against the owning slice.

Start with `definitions`, `worker`, and `enqueue` to calibrate coverage and
context usage on three library entrypoints. Use one fresh, read-only OpenCode
session per slice and start with at most three active sessions. Follow with the
remaining library slices and then application, example and tooling slices.
The coordinator validates each report against its file list and updates this
tracker. A failed or partial session does not close its outstanding items.

| Slice | Focus | Files | Source bytes |
| --- | --- | ---: | ---: |
| `definitions` | Public job, queue, group, catalog, producer and schedule declarations | 26 | 173,732 |
| `payload` | Schema, codecs, protected payloads and shared artifact contracts | 14 | 136,684 |
| `lifecycle` | Durable state, storage port, retry policy and operator contract | 21 | 135,904 |
| `worker` | Worker execution, handler failure, polling lifetime and telemetry | 14 | 65,607 |
| `enqueue` | Enqueue and PostgreSQL same-client transaction boundary | 12 | 74,015 |
| `flows` | Backend-neutral flows, fan-out and collection | 11 | 53,862 |
| `postgres-flows` | PostgreSQL flow and mixed-work adapters | 13 | 86,131 |
| `postgres-storage` | PostgreSQL standalone lifecycle, schema, maintenance and adapter composition | 14 | 130,029 |
| `durable-object` | Durable Object SQLite job and flow adapters | 11 | 77,644 |
| `public-testing` | Testing adapter, public API checks and remaining core/type fixtures | 30 | 126,121 |
| `worker-tests` | Worker, polling, leases and telemetry test suites | 17 | 166,612 |
| `postgres-job-tests` | PostgreSQL standalone jobs, attempt history and observability test suites | 3 | 117,701 |
| `postgres-flow-tests` | Real PostgreSQL flow and mixed-worker test suite | 1 | 139,700 |
| `operator-tests` | Core and PostgreSQL operator test suites | 8 | 83,098 |
| `playground-contracts` | Playground transport contracts, decoders and contract qualification | 22 | 79,251 |
| `playground-demo` | Demo, scenarios, live orchestration and their test suites | 21 | 114,758 |
| `playground-host` | Playground Worker entrypoint, execution host, providers and runtime tests | 29 | 146,199 |
| `playground-http` | Playground server/HTTP boundary and application integration tests | 30 | 162,567 |
| `playground-authority` | Private PostgreSQL authority and repair transaction boundaries | 17 | 118,886 |
| `playground-commands` | Repair command persistence, legacy job mapping and repair adapter tests | 16 | 134,082 |
| `playground-maintenance` | Operator persistence, read models and migrations in the playground Worker | 13 | 53,529 |
| `playground-state` | Browser state, job runtime, HTTP client and scopes | 18 | 122,345 |
| `playground-ui` | Playground presentation, detail navigation and browser fixtures | 28 | 75,439 |
| `website` | Website wiring, production components and illustration playback | 22 | 132,514 |
| `website-site-tests` | Website routes, browser, hosting and modernization qualification | 29 | 117,155 |
| `website-doc-examples` | Executable reference examples and reference checks | 45 | 143,350 |
| `deployment-examples` | Order tutorial and runnable Cloudflare consumer | 17 | 98,205 |
| `website-ui-state-tests` | Browser state, reads, reconciliation and operator UI test suites | 11 | 101,257 |
| `website-ui-interaction-tests` | Browser interactions, accessibility, navigation and visual controls | 11 | 125,432 |
| `website-ui-repair-tests` | Website repair workflow test suite | 9 | 70,644 |
| `website-ui-host-tests` | Website UI host, browser fixtures, payload rendering and deployment probes | 12 | 104,221 |
| `repo-tooling` | Repository tools, compiler and formatter tests, and Effect guidance examples | 21 | 45,968 |

## Assessment runs

The session is the source for report details and verification limits. These are
baseline assessments. **Needs work** records a finding for triage; it does not
approve a change. Peak input counts include cached input reported by the CLI.

| Slice | OpenCode session | Paths reported | Pending assessments | Peak input tokens |
| --- | --- | ---: | ---: | ---: |
| `definitions` | `ses_da2f34326ffekbJc8raudlBbSb` | 26 | 0 | 162,461 |
| `worker` | `ses_da2f3431affezW3LRvqfZdFivu` | 14 | 0 | 133,209 |
| `enqueue` | `ses_da2f3431effexWeIP5KKDZmU0l` | 12 | 1 | 129,513 |
| `lifecycle` | `ses_da2ec9917ffenfsuCmfjUvbpZK` | 21 | 0 | 157,234 |
| `postgres-storage` | `ses_da2ec9909ffeyt0ACc4rDKFT6W` | 14 | 1 | 127,603 |
| `payload` | `ses_da2ec991affeTjxlBHHRktoStg` | 14 | 0 | 140,688 |
| `flows` | `ses_da2e83563ffeqol0I31E81jbpW` | 11 | 0 | 126,789 |
| `durable-object` | `ses_da2e67761ffeJ4mODVSsXHXtBy` | 11 | 0 | 106,492 |
| `postgres-flows` | `ses_da2e67768ffezpB7eMIY2QFhxT` | 13 | 1 | 126,884 |
| `worker-tests` | `ses_da2e33c5bffeuwjrWpaoLjn0dK` | 17 | 1 | 133,720 |
| `public-testing` | `ses_da2e3745fffe1WVG8ZM7FMDJ9f` | 30 | 2 | 138,856 |
| `postgres-job-tests` | `ses_da2e11dd5ffefQ6IeovRQrcYuu` | 3 | 1 | 115,027 |
| `postgres-flow-tests` | `ses_da2dfcee0ffe3olOLm6z4TI8DX` | 1 | 0 | 120,433 |
| `operator-tests` | `ses_da2df7586ffe40uaNiqKsljCKf` | 8 | 0 | 105,918 |
| `playground-contracts` | `ses_da2deda70ffeGK2zvmXTW8JnO1` | 22 | 1 | 110,443 |
| `playground-demo` | `ses_da2ddd9e6ffeNMX1wvO6cssz84` | 21 | 2 | 122,840 |
| `playground-host` | `ses_da2dbcee5ffeTjY766TM1epfzL` | 29 | 5 | 114,683 |
| `playground-http` | `ses_da2dbc75fffelhCNCyXjyhAHmU` | 30 | 1 | 132,432 |
| `playground-authority` | `ses_da2db0fdcffezg0M0q2e8ss063` | 17 | 5 | 126,483 |
| `playground-commands` | `ses_da2d88c3affeT1IqsJu5NbFsfm` | 16 | 2 | 135,627 |
| `playground-maintenance` | `ses_da2d87e5effe7eP5RH0xgdoVXU` | 13 | 3 | 119,900 |
| `playground-state` | `ses_da2d76159ffe95302FQekbpkT3` | 18 | 0 | 124,733 |
| `playground-ui` | `ses_da2d4ee04ffew1zqCw3PPlgu4l` | 28 | 0 | 133,606 |
| `website` | `ses_da2d40999ffe9ZirckQnxXy1RY` | 22 | 3 | 147,892 |
| `website-site-tests` | `ses_da2d2f943ffebe5TIJjtndnX3u` | 29 | 9 | 139,825 |
| `deployment-examples` | `ses_da2d030dcffeGJlReTX8BaPp1g` | 17 | 2 | 87,113 |
| `website-doc-examples` | `ses_da2d0c382ffeIELw41jjIqQrzV` | 45 | 11 | 119,273 |
| `website-ui-state-tests` | `ses_da2ce9684ffeBu0L8I1xLgml2v` | 11 | 0 | 123,829 |
| `website-ui-interaction-tests` | `ses_da2cdc839ffetCEvVJ5eDu60T3` | 11 | 1 | 128,396 |
| `website-ui-repair-tests` | `ses_da2cc9314ffevfYgM693dPhgxI` | 9 | 1 | 107,430 |
| `website-ui-host-tests` | `ses_da2cb38e5ffeWhvnFF6GrA603q` | 12 | 3 | 128,125 |
| `repo-tooling` | `ses_da2caa285ffeakL8Usph1WeZGf` | 21 | 7 | 106,977 |

## Review prompt

Use the common prompt below with the baseline, the slice's focus, and only its
exact file list. Run locally with `opencode run` and keep the session ID and
output per slice. Use a fresh `plan` session with `--format json` and model
`openai/gpt-6.2-sol#medium`.

```text
Assess effect-jobs at <baseline>. Your slice is <slice>: <focus>.
Load the architecture, observability and error-handling skills. Apply library
guidance in src/ and application guidance at application entrypoints. Use the
accepted project contracts and relevant callers to resolve actual behavior.
Read the assigned files and use other source only as context. This is a
read-only baseline assessment: do not modify files, run deployments or start
other agents.

Return one row per assigned path: path | architecture | observability |
error handling | note. Use Aligned, Needs work, or N/A for each assessment.
Use Pending with a reason where evidence or coverage is incomplete. Explain N/A
briefly. Neither code style alone nor a missing test proves a behavior defect.

For each finding, give file:line, the reachable scenario, expected and actual
behavior, impact, and the smallest plausible fix. Flag potential changes to
public API, durable behavior, or telemetry contracts. Report cross-slice
findings separately, with the owning path. State what was verified.

Assigned paths:
<paths>
```

For the first wave, add a concrete scenario to each prompt:

- `definitions`: Trace an application-owned producer from declaration to enqueue.
  Check which requirements and errors the caller sees and what must remain
  independent of PostgreSQL and the runtime.
- `worker`: Trace an attempt through cancellation or a lost finalization
  acknowledgement. Check durable decisions and what each signal actually counts.
- `enqueue`: Compare joined and standalone enqueue after a lost commit response.
  Check transaction ownership, the caller-visible error, and which signals can
  claim a commit.

## File inventory

### src/

| File | Slice | Architecture | Observability | Error handling | Notes |
| --- | --- | --- | --- | --- | --- |
| `src/FailureCode.ts` | `worker` | Aligned | N/A | Aligned | Validated diagnostic identifiers; no emission here. Dynamic parsing is typed; definition-time throws are explicit and accepted. |
| `src/Job.ts` | `definitions` | Aligned | N/A | Aligned | Lazy, queue-independent contract; typed setup validation without codec services or an operational signal. |
| `src/JobApi.ts` | `definitions` | Needs work | N/A | Needs work | Inert catalog assembly preserves normal group keys, but a valid structural group can lose fields during snapshotting (F1). |
| `src/JobContract.ts` | `payload` | Aligned | Aligned | Aligned | Shared artifact limits, buffer ownership and separate Schema service requirements; errors expose bounded reasons. |
| `src/JobEnqueue.ts` | `enqueue` | Aligned | N/A | Aligned | SQL-free service and bounded public error. Contract only; emits no signal. |
| `src/JobFailure.ts` | `worker` | Aligned | N/A | Aligned | Outcome model with no emission. Checked factories and `OutcomeUnknown` match the accepted contract. |
| `src/JobFlow.ts` | `flows` | Aligned | N/A | Aligned | Inert, backend-neutral declaration; snapshots bindings and rejects invalid definitions in the typed channel. Result-handler typing issue is owned by `Handlers.ts`. N/A: no execution boundary. |
| `src/JobGroup.ts` | `definitions` | Needs work | Needs work | Needs work | Typed installation and per-invocation scopes; structural snapshots and trace parentage need work (F1, F2). |
| `src/JobId.ts` | `definitions` | Aligned | N/A | Aligned | Pure branded schema; rejects empty IDs through decoding and has no operational signal. |
| `src/JobIdentity.ts` | `definitions` | Aligned | N/A | Aligned | Pure identity rules; operation-ID failures preserve the rule without exposing the ID. The synchronous declaration utility explicitly documents its throw. |
| `src/JobLifecycle.ts` | `lifecycle` | Aligned | N/A | Aligned | Pure DB-time plans. Claim and release leave attempts alone; finalization and stall recovery advance separate counters. |
| `src/JobOperators.ts` | `lifecycle` | Aligned | N/A | Aligned | Service contract only. Ambient transaction, provisional results, typed refusals, and codec requirements stay explicit. |
| `src/JobPayload.ts` | `payload` | Aligned | Aligned | Needs work | App owns keys and crypto; typed provider details stay private. Setup accepts an envelope that cannot produce JSON (F5). |
| `src/JobPayloadCodec.ts` | `payload` | Needs work | Aligned | Needs work | Validates before domain decode and relies on enqueue/attempt telemetry. Encode validates a different value from the one it persists (F3). |
| `src/JobPolicy.ts` | `lifecycle` | Aligned | N/A | Fixed | Explicit `null` policy inputs reach typed validation (F1), fixed in `fix/policy-explicit-null`. Local qualification and independent review passed; integration is pending. |
| `src/JobPolling.ts` | `worker` | Needs work | Needs work | Needs work | Shutdown correctly separates admissions and executions, but the owner does not observe an unexpectedly terminated admission fiber (W1). |
| `src/JobProducer.ts` | `definitions` | Aligned | Aligned | Fixed | Producer setup rejects an explicit `null` policy instead of applying defaults (F4), fixed in `fix/policy-explicit-null`. Local qualification and independent review passed; integration is pending. |
| `src/JobQueue.ts` | `definitions` | Aligned | N/A | Aligned | Logical queue only; invalid names fail in lazy setup, which has no operational signal. |
| `src/JobRetryPolicy.ts` | `lifecycle` | Aligned | N/A | Fixed | Pure retry builders retain invalid `null` input for typed assembly validation (F1), fixed in `fix/policy-explicit-null`. Local qualification and independent review passed; integration is pending. |
| `src/JobSchedule.ts` | `definitions` | Needs work | Needs work | Aligned | Read-only service with safe typed failure mapping; capture retains the installation span and scope (F2, F3). Empty-catalog rejection is owned by the PostgreSQL reader (X1). |
| `src/JobStorage.ts` | `lifecycle` | Aligned | Needs work | Needs work | Inert, replaceable service. Preserves Fail/Die/Interrupt structure, but erases recovery commit knowledge before classification (F2). |
| `src/JobStore.ts` | `lifecycle` | Aligned | N/A | Needs work | Port declarations own no signals. The recovery contract leaves uncertainty in provider `E`; the configured port cannot express it (F2). |
| `src/JobTelemetry.ts` | `worker` | Aligned | Fixed | Needs work | W2, W5 and W6 are fixed in `fix/job-observer-semantics`: owned metadata, monotonic duration, and handler classification. Full local qualification and independent review completed. Review confirmed a pre-existing follow-up: external interruption can drop a cleanup defect during Exit replay. The separate flow lookup timeout issue remains tracked under `Execution.ts` (W7). |
| `src/JobTransaction.ts` | `enqueue` | Aligned | N/A | Aligned | Opaque capability with a typed lifetime rejection and no commit authority. Contract only. |
| `src/JobWorker.ts` | `worker` | Aligned | N/A | Aligned | Inert service and public facade; operation telemetry belongs to the engine. Setup errors and drain outcomes are explicit. |
| `src/Testing.ts` | `public-testing` | Aligned | Needs work | Aligned | F1, lines 53–82 and 104: fresh recorder; gates mode before real preparation; synthetic success omits persistence admission, deduplication, and commit. |
| `src/cloudflare/DurableObjectSqlite.ts` | `durable-object` | Aligned | N/A | N/A | Re-export only; the transaction implementation and application own acknowledgement. |
| `src/cloudflare/DurableObjectSqliteFlow.ts` | `durable-object` | Aligned | Fixed | Aligned | The missing provisional root enqueue observation is fixed in `fix/flow-enqueue-observability`. Packed workerd and independent review passed; integration is pending. |
| `src/index.ts` | `definitions` | Aligned | N/A | N/A | Intentionally empty root; no operation or failure boundary. |
| `src/internal/DeclarationTypes.ts` | `definitions` | Aligned | N/A | N/A | Type-only key checks; no runtime operations or failures. |
| `src/internal/JobTransaction.ts` | `enqueue` | Aligned | N/A | Aligned | Checks lifetime before preparation and again before insertion. The capability does not own transaction completion. |
| `src/internal/ProducerDeclaration.ts` | `definitions` | Aligned | N/A | Aligned | Pure name and duplicate validation returns an indexed, actionable `Result`; no operational signal. |
| `src/internal/Time.ts` | `lifecycle` | Aligned | N/A | Aligned | Pure UTC schema enforces durable timestamp bounds for producer and retry inputs. |
| `src/internal/codec/CanonicalJson.ts` | `payload` | Aligned | N/A | Aligned | Pure canonicalization with typed failures. V1 deliberately normalizes `-0` to `0`; the caller must validate the normalized wire value. |
| `src/internal/codec/EncryptedBoundary.ts` | `payload` | Fixed | N/A | N/A | The overly broad membership check (F2) is fixed in `fix/payload-protection-boundaries`. Full local qualification and independent review passed; integration is pending. |
| `src/internal/codec/ProtectedProjection.ts` | `payload` | Fixed | N/A | Fixed | F1 (different protection in overlapping transformed wire branches) was integrated in [PR #112](https://github.com/nr1brolyfan/effect-jobs/pull/112) at `e4a2e51a`. F2 (protection boundary), F4 (discarded defect), and checked-envelope coverage are fixed in `fix/payload-protection-boundaries`. Full local qualification and independent review passed; integration is pending. |
| `src/internal/do-sqlite/Flow.ts` | `durable-object` | Aligned | Needs work | Aligned | Publication and its receipt are atomic; the shared signals do not measure committed flow phase changes. |
| `src/internal/do-sqlite/FlowCleanup.ts` | `durable-object` | Aligned | N/A | Aligned | Explicit bounded maintenance; the documented library cleanup signal is PostgreSQL-scoped. |
| `src/internal/do-sqlite/FlowProgress.ts` | `durable-object` | Aligned | N/A | Aligned | Read-only progress query; no execution or telemetry boundary. |
| `src/internal/do-sqlite/FlowReadiness.ts` | `durable-object` | Aligned | N/A | Aligned | Read-only layout and constraint check; setup reporting belongs to the caller. |
| `src/internal/do-sqlite/FlowSettlement.ts` | `durable-object` | Aligned | Needs work | Needs work | Normal settlement is atomic; the trusted-link quarantine path and settlement signal are missing. |
| `src/internal/do-sqlite/FlowWorker.ts` | `durable-object` | Aligned | Aligned | Aligned | Composes the shared worker and reads result pages under the original Collect lease. |
| `src/internal/do-sqlite/Storage.ts` | `durable-object` | Aligned | N/A | Aligned | Native SQL and DB-time primitives; no independent telemetry boundary. |
| `src/internal/do-sqlite/Store.ts` | `durable-object` | Aligned | Aligned | Needs work | Shared observers own worker signals; corrupt rows block progress and claim reconciliation skips the sync barrier. |
| `src/internal/do-sqlite/Transaction.ts` | `durable-object` | Aligned | N/A | Aligned | Owns callback lifetime and native settlement; callers own the operation signal. |
| `src/internal/flow/Handlers.ts` | `flows` | Aligned | Aligned | Needs work | Captures services, creates a fresh invocation scope, and leaves outcome reporting to the worker. An optional result declaration can let a result-bearing child install a `void` callback. |
| `src/internal/flow/Plan.ts` | `flows` | Aligned | N/A | Aligned | Invocation-local tokens, stable membership identities, and whole-plan validation before writes. N/A: preparation is covered by the worker’s handler observation. |
| `src/internal/flow/Progress.ts` | `flows` | Aligned | N/A | Aligned | Distinguishes absent rows from inconsistent metadata and checks the phase against the reported settlements. Relies on adapters for complete membership identity; see cross-slice finding 1. N/A: read-model decoder. |
| `src/internal/flow/ReconciliationWindow.ts` | `flows` | Aligned | N/A | Aligned | Computes a bounded evidence-retention deadline from storage time and the writer’s budget. N/A: arithmetic helper. |
| `src/internal/flow/Results.ts` | `flows` | Aligned | Aligned | Needs work | Alias-bound decoder, invocation/alias-bound cursor, and typed artifact and availability failures. A malformed page request can defect before validation. |
| `src/internal/flow/Root.ts` | `flows` | Aligned | N/A | Aligned | Validates and encodes a root inside the caller’s transaction path, without acquiring commit authority. N/A: preparation helper. |
| `src/internal/flow/Worker.ts` | `flows` | Aligned | Aligned | Aligned | Composes the shared bounded engine over integrated ports and validates configured queues; the engine owns attempt telemetry. |
| `src/internal/lifecycle/Artifacts.ts` | `lifecycle` | Aligned | N/A | Aligned | Structural validation and byte copying; codec validation remains separate. No signal owned here. |
| `src/internal/lifecycle/FinalizationReceipt.ts` | `lifecycle` | Aligned | N/A | Aligned | Pure receipt codec and request equivalence. Round-trip preserved the tested request. |
| `src/internal/lifecycle/Reconciliation.ts` | `lifecycle` | Needs work | N/A | Needs work | Snapshot equality cannot prove exact command identity (F3). Separate test-only orchestration differs from live worker policy (F4). The worker owns operation signals. |
| `src/internal/policy/Retry.ts` | `lifecycle` | Aligned | N/A | Aligned | Pure bounded delay calculation; preserves stored `Full` semantics and keeps entropy outside the planner. |
| `src/internal/telemetry/HealthModel.ts` | `worker` | Aligned | Aligned | N/A | Separates sample time, bounded count, saturation and no oldest row. Data model only; no failure handling. |
| `src/internal/testing/Memory.ts` | `public-testing` | Aligned | Needs work | Needs work | F1 and F2, lines 126–155 and 210–295: standalone storage models reserve, conflicts, and fenced transitions; command errors diverge from durable adapters. |
| `src/internal/worker/Capability.ts` | `worker` | Aligned | N/A | Aligned | Internal dispatch capability separates contention, uncertainty and start. No telemetry sink. |
| `src/internal/worker/Drain.ts` | `worker` | Aligned | Aligned | Aligned | Transfers the permit to the execution fiber and awaits admitted children. Results summarize dispatch, not job success. |
| `src/internal/worker/Execution.ts` | `worker` | Aligned | Needs work | Aligned | Conservative finalization and bounded reconciliation; a flow phase-read timeout is mislabeled as the attempt deadline (W7). |
| `src/internal/worker/GroupWorker.ts` | `worker` | Aligned | N/A | Aligned | Resolves complete handler installations and fixes queue concurrency before dispatch. Assembly owns no operation signal. |
| `src/internal/worker/Handler.ts` | `worker` | Aligned | N/A | Aligned | Captured ports distinguish handler and infrastructure failures. No emission at the port. |
| `src/internal/worker/QueueRun.ts` | `worker` | Aligned | N/A | N/A | Internal validated run data only; no execution, emission or recovery. |
| `src/internal/worker/Results.ts` | `worker` | Aligned | N/A | Aligned | Explicit dispatch outcomes and backoff phases; consumers own interpretation and emission. |
| `src/internal/worker/Runtime.ts` | `worker` | Aligned | Needs work | Fixed | W3 (mixed storage failure treated as ordinary interruption) is fixed in `fix/worker-mixed-storage-causes`. Full local qualification and independent review passed; integration is pending. W4 (acknowledged partial recovery rows are uncounted) remains open. |
| `src/postgresql/PostgreSqlDrizzleSchema.ts` | `postgres-storage` | Aligned | N/A | Aligned | Optional migration declarations share the runtime mapping. No runtime signal ownership; invalid mappings fail before SQL. |
| `src/postgresql/PostgreSqlFlow.ts` | `postgres-flows` | Aligned | Fixed | Aligned | The missing provisional root enqueue signal (F3) is fixed in `fix/flow-enqueue-observability`. PostgreSQL on Node and Bun and independent review passed; integration is pending. |
| `src/postgresql/PostgreSqlJobs.ts` | `postgres-storage` | Needs work | Aligned | Needs work | Construction is inert and cleanup is explicit. The explicit-handle transaction branch provides an operator service that cannot use its validated transaction. |
| `src/postgresql/PostgreSqlMixed.ts` | `postgres-flows` | Aligned | Fixed | Aligned | The missing provisional root enqueue signal (F3) is fixed in `fix/flow-enqueue-observability`. PostgreSQL on Node and Bun and independent review passed; integration is pending. |
| `src/postgresql/PostgreSqlNative.ts` | `enqueue` | Aligned | Aligned | Needs work | Exact-client join and separate owned transaction. Owned span status is sanitized; the outcome attribute carries the result. Error provenance and confirmed rollback classification need work. |
| `src/postgresql/PostgreSqlSchema.ts` | `postgres-storage` | Aligned | N/A | Aligned | Application-owned DDL and additive migrations. Pure SQL generation owns no runtime signals. |
| `src/postgresql/PostgreSqlTransaction.ts` | `enqueue` | Aligned | N/A | Aligned | The adapter contract distinguishes acknowledged commit, known rollback, and uncertainty. Contract only. |
| `src/postgresql/internal/AttemptHistory.ts` | `postgres-storage` | Aligned | Aligned | Aligned | Opt-in evidence is written atomically with the transition. Reads and expiry cleanup are bounded; history confers no replay authority. |
| `src/postgresql/internal/Flow.ts` | `postgres-flows` | Needs work | Needs work | Aligned | Publication and settlement retain exact evidence; expiry drops the parent scope, and join-driven death is uncounted (F1, F5). |
| `src/postgresql/internal/FlowCleanup.ts` | `postgres-flows` | Aligned | Needs work | Aligned | Bounded deletion honors retention and reconciliation holds; no committed cleanup signal (F4). |
| `src/postgresql/internal/FlowProducer.ts` | `postgres-flows` | Aligned | N/A | Aligned | Private transaction bridge; the enqueue callback owns its signal. Conflicting execution modes or join policies abort the transaction. |
| `src/postgresql/internal/FlowProgress.ts` | `postgres-flows` | Aligned | N/A | Aligned | Single-snapshot diagnostic read with typed failures; no separate operation signal is specified. |
| `src/postgresql/internal/FlowReadiness.ts` | `postgres-flows` | Aligned | N/A | Aligned | Checks flow constraints and layout at startup; readiness failure is returned to the caller. |
| `src/postgresql/internal/FlowSchema.ts` | `postgres-flows` | Aligned | N/A | N/A | App-applied DDL defines ownership and result constraints; no runtime signal or error translation. |
| `src/postgresql/internal/Health.ts` | `postgres-storage` | Aligned | Aligned | Aligned | Explicit reporter publishes bounded counts, saturation and freshness after a successful sample. A failed sample does not publish healthy zeroes. |
| `src/postgresql/internal/MixedNative.ts` | `postgres-flows` | Aligned | Needs work | Aligned | Correctly classifies a read failure as NotCommitted, after the SQL client span has already seen it (F2). |
| `src/postgresql/internal/MixedReadiness.ts` | `postgres-flows` | Pending | N/A | Aligned | Typed startup checks reviewed; live role and ACL behavior was not verified. No separate operation observer is specified. |
| `src/postgresql/internal/MixedRouting.ts` | `postgres-flows` | Aligned | Needs work | Aligned | Indexed routing verifies durable identity and refuses inconsistent work; expiry can silently omit an inconsistent owned edge (F6). |
| `src/postgresql/internal/MixedSchema.ts` | `postgres-flows` | Aligned | N/A | N/A | App-applied DDL defines the immutable route key and indexes; no runtime signal or error translation. |
| `src/postgresql/internal/MixedWorker.ts` | `postgres-flows` | Aligned | Aligned | Aligned | Dispatches from exact claim route evidence and uses the shared worker operation observers. |
| `src/postgresql/internal/Operators.ts` | `postgres-storage` | Needs work | Pending | Needs work | Locking and provisional writes are aligned on the native path. The explicit-handle path is disconnected; serialized failure spans were not checked. |
| `src/postgresql/internal/Producer.ts` | `enqueue` | Aligned | N/A | Needs work | Insert/compare uses the supplied transaction and has no terminal signal. Its clock wrapper overwrites `Unknown`. |
| `src/postgresql/internal/Readiness.ts` | `postgres-storage` | Aligned | N/A | Needs work | Explicit introspection owns no completion signal. The producer-key check accepts a constraint that enqueue cannot use. |
| `src/postgresql/internal/Rows.ts` | `postgres-storage` | Aligned | N/A | Aligned | Row decoding, driver integer conversion and snapshot writes are adapter responsibilities. Helpers own no operation signal. |
| `src/postgresql/internal/Schedule.ts` | `postgres-storage` | Aligned | N/A | Needs work | One bounded metadata read with queue-wide recovery hints. No separate library signal is required by the accepted contract. Rejects a valid empty catalog. |
| `src/postgresql/internal/Store.ts` | `postgres-storage` | Aligned | Needs work | Needs work | Lost-acknowledgement handling and acknowledged-transition metrics align. Claim-time quarantine can report `Empty` and look like a healthy idle poll. |

### tests/

| File | Slice | Architecture | Observability | Error handling | Notes |
| --- | --- | --- | --- | --- | --- |
| `tests/contracts/ClaimReserve.ts` | `public-testing` | Pending | N/A | Aligned | F3, lines 19–44: checks unchanged state at 99 ms and Active with the caller token at 100 ms; the public memory Layer is not the in-memory fixture used here. |
| `tests/core/FinalizedAttempts.test.ts` | `lifecycle` | Aligned | N/A | Aligned | Checks retained policy and physical-counter mappings plus distinct attempt and stall counters. No signal oracle. |
| `tests/core/IdentityEffect.test.ts` | `public-testing` | Needs work | N/A | Aligned | F4, lines 110–128: proves the report helper’s typed preparation rejection under an evaluating stub; also checks exact lazy identity snapshots. |
| `tests/core/JobConstructor.test.ts` | `public-testing` | Aligned | N/A | Aligned | Checks lazy frozen snapshots, typed invalid definitions versus getter defects, bounded schema diagnostics, and selected codec path round trips. |
| `tests/core/JobContract.test.ts` | `public-testing` | Aligned | N/A | Aligned | Checks result constructors, checked failure values, retry command conversion, and selected mail mappings; same-ID construction and null finalization do not exercise storage. |
| `tests/core/JobIdentity.test.ts` | `public-testing` | Aligned | N/A | Aligned | Checks UTF-8 and Unicode scalar bounds, exact strings, declaration diagnostics, and duplicates; gives no evidence about database collation. |
| `tests/core/JobPolicy.test.ts` | `lifecycle` | Aligned | N/A | Aligned | Checks typed Fail rather than throw/Die for covered inputs and verifies exact duration conversion. No signal oracle. |
| `tests/core/JobRetryPolicy.test.ts` | `lifecycle` | Aligned | N/A | Aligned | Checks cap, sample, cutoff, exhaustion and retained formats. Snapshot replay assertions do not establish adapter receipt identity. No signal oracle. |
| `tests/core/JobTransaction.test.ts` | `enqueue` | Aligned | N/A | Aligned | Scoped capability, provisional result, and error forwarding. No telemetry or physical COMMIT oracle at this layer. |
| `tests/core/ProducerSetup.test.ts` | `public-testing` | Aligned | N/A | Aligned | Checks lazy setup snapshots, typed configuration errors versus getter defects, and policy snapshotting through an explicit transaction fixture. |
| `tests/core/codec/CausePreservation.test.ts` | `payload` | Aligned | Aligned | Aligned | Checks mixed causes, private markers in typed errors, and worker non-finalization. |
| `tests/core/codec/Encrypted.test.ts` | `payload` | Aligned | Aligned | Aligned | Tests wire privacy, rotation, independent services and worker isolation. Privacy assertions cover artifacts and errors. |
| `tests/core/codec/EncryptedFixture.ts` | `payload` | Aligned | N/A | Aligned | Test-only app-owned AES-GCM/HMAC adapter; no telemetry boundary. |
| `tests/core/codec/EncryptedSetup.test.ts` | `payload` | Aligned | N/A | Aligned | Tests lazy setup, typed rejection and captured services; no telemetry boundary. |
| `tests/core/codec/PayloadCodec.test.ts` | `payload` | Aligned | Aligned | Aligned | Golden bytes, protected-union projections, bounds and safe error fields. |
| `tests/core/codec/RecoverableValidation.test.ts` | `payload` | Aligned | Aligned | Aligned | Checks typed validation precedence, repeatability and redacted reflection failures. |
| `tests/core/definitions/Bindings.test.ts` | `definitions` | Aligned | N/A | Aligned | Port doubles exercise all three enqueue paths, immutable defaults, and pre-insert rejection. No telemetry assertions. |
| `tests/core/definitions/Definitions.test.ts` | `definitions` | Aligned | N/A | Aligned | Test-only protocol path exercises typed failures, defect/interruption separation, and closed handles. No telemetry assertions. |
| `tests/core/definitions/JobApi.test.ts` | `definitions` | Aligned | N/A | Aligned | Tests catalog selection, installation keys, and typed startup rejection. No telemetry assertions. |
| `tests/core/definitions/JobContract.test.ts` | `definitions` | Aligned | N/A | Aligned | Tests public construction and codec services through producer/group boundaries. No telemetry assertions. |
| `tests/core/definitions/JobGroup.test.ts` | `definitions` | Aligned | N/A | Aligned | Tests independent keys, per-invocation scopes, and failed acquisition cleanup. No telemetry assertions. |
| `tests/core/definitions/ProducerAssembly.test.ts` | `definitions` | Aligned | N/A | Aligned | Tests immutable assembly and typed setup/enqueue rejection. No telemetry assertions. |
| `tests/core/definitions/ProducerBinding.test.ts` | `definitions` | Aligned | N/A | Aligned | Tests pre-encoding authority, seal failure, metadata snapshots, and worker consumption. No telemetry assertions. |
| `tests/core/definitions/ProducerRouting.test.ts` | `definitions` | Aligned | N/A | Aligned | Tests fixed/selectable routing and typed rejection before seal or insert. No telemetry assertions. |
| `tests/core/definitions/ProtocolConsumer.ts` | `definitions` | Aligned | N/A | Aligned | Test-only options decoder with native Schema errors; no execution or telemetry boundary. |
| `tests/core/definitions/ProtocolJob.ts` | `definitions` | Aligned | Aligned | Aligned | Test-only injection seam reuses production observers and preserves injected failures. |
| `tests/core/definitions/ProtocolRegistry.ts` | `definitions` | Aligned | N/A | Aligned | Test-only, per-Layer registry with typed duplicate rejection; no operational telemetry. |
| `tests/core/definitions/Refinements.test.ts` | `definitions` | Aligned | N/A | Aligned | Exercises default immutability and diagnostic bounds; custom encoder coverage is fixture-only. No telemetry assertions. |
| `tests/core/definitions/StorageAdmission.test.ts` | `definitions` | Aligned | N/A | Aligned | Statement-port tests distinguish inadmissible new writes from matching replays and conflicts. No telemetry assertions. |
| `tests/core/definitions/Testing.test.ts` | `definitions` | Aligned | N/A | Aligned | Exercises the public recorder, typed scope misuse, and no record after failed preparation. No telemetry assertions. |
| `tests/core/definitions/TransactionProducer.test.ts` | `definitions` | Aligned | N/A | Aligned | Adapter doubles exercise join and callback expiry. No telemetry assertions or live database claims. |
| `tests/core/flow/Definition.test.ts` | `flows` | Aligned | N/A | Aligned | Checks inert setup, typed results and service requirements, and rejection of invalid declarations and decoder overrides. N/A: no telemetry oracle. |
| `tests/core/flow/Plan.test.ts` | `flows` | Aligned | N/A | Aligned | Checks stable ordering and identity, foreign tokens, invalid payloads, and row/byte bounds. N/A: no telemetry oracle. |
| `tests/core/flow/Results.test.ts` | `flows` | Aligned | N/A | Aligned | Checks the combined result/projection limit and a typed, value-free failure. N/A: no telemetry oracle. |
| `tests/core/lifecycle/ClaimProbe.test.ts` | `lifecycle` | Aligned | N/A | Needs work | Runs the PostgreSQL store through a scripted adapter. Its legacy `catchTags` oracle accepts the mixed-cause loss in C1. No signal oracle. |
| `tests/core/lifecycle/CreationTime.test.ts` | `lifecycle` | Aligned | N/A | Aligned | Checks creation-time preservation and rejects malformed timestamps. No signal oracle. |
| `tests/core/lifecycle/StoreCause.test.ts` | `lifecycle` | Aligned | N/A | Aligned | Checks the raw PostgreSQL store’s reasons, annotations, and no replay. Does not exercise configured recovery translation or the post-claim probe. No signal oracle. |
| `tests/core/lifecycle/artifacts.test.ts` | `lifecycle` | Aligned | N/A | Aligned | Checks bounded diagnostics and non-aliasing; distinguishes structure from codec validity. No signal oracle. |
| `tests/core/lifecycle/fixtures.ts` | `lifecycle` | Aligned | N/A | N/A | Deterministic fixture builders; no production failure boundary or signal. |
| `tests/core/lifecycle/reconciliation.test.ts` | `lifecycle` | Needs work | N/A | Aligned | Valid oracles for the helper and snapshot evidence; orchestration cases exercise a different implementation from the live worker (F4). No signal oracle. |
| `tests/core/lifecycle/transitions.test.ts` | `lifecycle` | Aligned | N/A | Aligned | Checks due and expiry equality, fencing, budget exhaustion, retention, and arithmetic failures. No signal oracle. |
| `tests/core/operators/Ambient.test.ts` | `operator-tests` | Needs work | N/A | Needs work | A1: the fixture cannot distinguish transaction fallback or buffer aliasing; it does not observe telemetry. |
| `tests/core/operators/CreationTime.test.ts` | `operator-tests` | Aligned | N/A | N/A | Checks DB creation time separately from availability and duplicate preservation; no telemetry or failure-path oracle. |
| `tests/core/operators/GenericCause.test.ts` | `operator-tests` | Aligned | Aligned | Aligned | Exercises both public composition paths and checks cause annotations, typed translation, defects, and interrupts; no exporter is involved. |
| `tests/core/operators/Plans.test.ts` | `operator-tests` | Aligned | N/A | Aligned | Pure plans check stale guards, strict cutoff, bounds, and Cancelled invariants; no telemetry boundary. |
| `tests/core/operators/Readiness.test.ts` | `operator-tests` | Aligned | N/A | Needs work | A2: checks read-only introspection, but the negative cases accept any failed Exit; no telemetry boundary. |
| `tests/core/operators/Repair.test.ts` | `operator-tests` | Aligned | N/A | Needs work | A3: corrected-redrive authority ordering is not proven; SQL capture is a test oracle rather than telemetry. |
| `tests/core/operators/Storage.test.ts` | `operator-tests` | Needs work | N/A | N/A | A4: the claimed four-CHECK parity can pass with missing Drizzle checks; no telemetry or failure channel. |
| `tests/core/worker/ClaimReserve.test.ts` | `worker-tests` | Aligned | N/A | Aligned | Shared 99/100 ms boundary oracle checks the fixture’s typed rejection and unchanged row; no telemetry exercised. |
| `tests/core/worker/ExporterIsolation.test.ts` | `worker-tests` | Aligned | Needs work | Needs work | Scoped exporter ownership is correct; transport and synchronous defect assertions admit false passes. |
| `tests/core/worker/GroupWorker.test.ts` | `worker-tests` | Aligned | N/A | Aligned | Public construction, queue isolation, shared permits and applied-write response loss are exercised; no telemetry asserted. |
| `tests/core/worker/Harness.ts` | `worker-tests` | Aligned | N/A | Needs work | Explicit in-memory fixture boundary; finalization accepts stale snapshots that actual adapters reject; no telemetry owned. |
| `tests/core/worker/Memory.test.ts` | `worker-tests` | Aligned | N/A | Aligned | Public producer and worker with the actual memory adapter exercise routing, retry and expiry; no telemetry asserted. |
| `tests/core/worker/NativeTelemetry.test.ts` | `worker-tests` | Aligned | Needs work | Needs work | Actual JSON/protobuf serializers are wired to a transport double; SQL-specific export and exact failure channels need stronger assertions. |
| `tests/core/worker/Observability.test.ts` | `worker-tests` | Aligned | Needs work | Aligned | Bounded labels and timeout classification are covered; the in-flight oracle checks the final zero without proving live balance. |
| `tests/core/worker/Polling.test.ts` | `worker-tests` | Pending | N/A | Aligned | Public scoped Layer, backoff and shutdown paths are covered; the cold-import claim remains unverified because its test observes construction only; no telemetry asserted. |
| `tests/core/worker/PostgreSqlConfiguration.test.ts` | `worker-tests` | Aligned | N/A | Aligned | Both constructors check the typed budget error before adapter activity; constructor-only scope has no telemetry. |
| `tests/core/worker/ProtocolWorker.ts` | `worker-tests` | Aligned | N/A | N/A | Explicit test-only entry to the shared engine; no instrumentation or error translation of its own. |
| `tests/core/worker/Regressions.test.ts` | `worker-tests` | Needs work | Aligned | Aligned | Span completion and cause channels have structural checks; the “public parallel drains” case calls the internal protocol fixture. |
| `tests/core/worker/Retry.test.ts` | `worker-tests` | Aligned | N/A | Needs work | The oracle proves command reuse and persisted delay arithmetic; it does not prove one random draw; no telemetry asserted. |
| `tests/core/worker/Schedule.test.ts` | `worker-tests` | Aligned | N/A | Aligned | Covers bounded read-hint semantics and safe errors through the query double and configured service; no telemetry asserted. |
| `tests/core/worker/Shutdown.test.ts` | `worker-tests` | Aligned | N/A | Needs work | Public polling checks grace, resource lifetime and committed state; the interrupted-claim oracle misses reconciliation and re-admission; no telemetry asserted. |
| `tests/core/worker/Storage.test.ts` | `worker-tests` | Aligned | N/A | Aligned | Covers provider context and lifetime, safe typed mapping, mixed-cause preservation and no finalization replay; error sanitization is tested at the port, with no telemetry sink. |
| `tests/core/worker/TelemetryPrivacy.test.ts` | `worker-tests` | Aligned | Aligned | Aligned | Structural void-completion and private-marker checks complement durable-state and invalid-recovery-count assertions. |
| `tests/core/worker/Worker.test.ts` | `worker-tests` | Aligned | Needs work | Needs work | Real execution engine through the protocol fixture; privacy, unsupported-dispatch and deadline assertions have specific blind spots below. |
| `tests/effect.test.ts` | `repo-tooling` | Aligned | N/A | Aligned | The smoke tests assert service provision, typed Schema failure and scoped release; telemetry is outside their scope. |
| `tests/formatter.test.ts` | `repo-tooling` | Aligned | N/A | Aligned | The oracle checks configuration and fails on Git execution errors; telemetry is outside its scope. |
| `tests/poc/EncryptedPayload.test.ts` | `payload` | Aligned | N/A | Aligned | Historical experiment distinguishes current isolation from proposed retry; logger suppression is test setup. **Pending:** suite not rerun. |
| `tests/poc/EncryptedPayload.ts` | `payload` | Aligned | N/A | N/A | Test-only historical adapter; no telemetry owner or production recovery contract. |
| `tests/postgresql/Adapter.ts` | `postgres-storage` | Aligned | N/A | Aligned | Fixture adapter validates handles and sanitizes typed driver failures; it owns no exporter. See the separate finding in its transaction manager. |
| `tests/postgresql/AttemptHistory.test.ts` | `postgres-job-tests` | Pending | Aligned | Aligned | Live-SQL oracles cover migration, transactional capture, retention and fencing; exact old-binary compatibility is pending because the default uses the current writer with capture off. |
| `tests/postgresql/CreationTime.test.ts` | `postgres-storage` | Aligned | N/A | Aligned | Disposable-PG fixture covers migration, rollback, duplicate production and timestamp immutability. It does not own telemetry. |
| `tests/postgresql/Flow.test.ts` | `postgres-flow-tests` | Aligned | N/A | Needs work | Public flow tests and private fault injection cover distinct boundaries; the fixture owns no telemetry contract. Tighten the concurrent settlement and exact-result oracles. Runtime verification is Pending because dependencies are absent and no database was used. |
| `tests/postgresql/Jobs.test.ts` | `postgres-job-tests` | Aligned | Aligned | Needs work | Independent SQL reads cover durable jobs and payloads; the claim diagnostic captures local logs and spans; the interruption oracle accepts the wrong failure channel. |
| `tests/postgresql/Observability.test.ts` | `postgres-job-tests` | Aligned | Needs work | Needs work | Real SQL backs the health results, and one transition counter is read from the local registry; cleanup visibility, failed-sample preservation and exact input rejection are unproved. |
| `tests/postgresql/Schema.test.ts` | `postgres-storage` | Aligned | N/A | Aligned | Declaration tests cover mappings, invalid names and structural metadata. They own no runtime telemetry. |
| `tests/postgresql/operators/Operators.test.ts` | `operator-tests` | Needs work | N/A | Needs work | A5–A6: rollback and race oracles can pass for the wrong reason; no exporter is involved. PostgreSQL execution is Pending. |
| `tests/postgresql/vitest.config.ts` | `postgres-storage` | Aligned | N/A | N/A | Fixture resolution and test discovery only; no runtime telemetry or recovery policy. |
| `tests/qualification/SourceExports.test.ts` | `public-testing` | Aligned | N/A | Aligned | Checks source mapping and rejection of malformed manifest entries; fixture assertions do not load installed exports or declarations. |
| `tests/qualification/d6-pg/ApplicationTransactions.ts` | `enqueue` | Aligned | Aligned | Needs work | The fixture owns the connection and control commands. SQL counters record attempts; failed rollback can suppress the body error. |
| `tests/qualification/d6-pg/PgBridge.ts` | `enqueue` | Aligned | N/A | Aligned | Explicit-handle prototype delegates control and forwards errors; it emits no terminal signal. |
| `tests/qualification/d6-pg/PgDriver.ts` | `enqueue` | Aligned | N/A | N/A | Shared `pg` module re-export; no operation or error mapping. |
| `tests/qualification/d6-pg/qualification.test.ts` | `enqueue` | Aligned | Aligned | Aligned | Independent observer distinguishes durable rows from SQL attempts. This loss test covers the explicit joined route. |
| `tests/qualification/drizzle-native/NativeCause.test.ts` | `enqueue` | Aligned | N/A | Pending | Synthetic control-failure oracle. Its “joined” case establishes a transaction, and the fixture does not model durable rows or capture telemetry. |
| `tests/toolchain.test.ts` | `repo-tooling` | Aligned | N/A | Pending | Positive and diagnostic-specific negative controls are present; patched compiler and Oxlint execution were not verified. No telemetry is owned. |
| `tests/types/api-refinements.ts` | `public-testing` | Needs work | N/A | Pending | F5, lines 61–70: annotated effects give assignability checks; the purported service-retention check sees the annotation, not the inferred call. |
| `tests/types/catalog-group-selection.ts` | `public-testing` | Aligned | N/A | Aligned | Checks that one handler Layer cannot satisfy another group and that catalog picks preserve only the selected requirements. |
| `tests/types/catalog.ts` | `public-testing` | Aligned | N/A | Aligned | Checks handler setup, invocation and decode requirements, setup failure retention, group completeness, and rejection of unmapped domain failures. |
| `tests/types/codec.ts` | `public-testing` | Aligned | N/A | Aligned | Checks decoded input and output types, distinct encode/decode services, and a fallible encoder; makes no claim about runtime codec behavior. |
| `tests/types/contracts.ts` | `public-testing` | Aligned | N/A | Aligned | Checks branded IDs, handler authority, prepared artifacts, and channel assignability; internal transaction helpers make this partly a source-level fixture. |
| `tests/types/definitions.ts` | `public-testing` | Aligned | N/A | Aligned | Checks explicit transaction authority, slot typing, service requirements, and handler adaptation; the non-`never` check does not pin every error member. |
| `tests/types/encrypted-setup.ts` | `public-testing` | Aligned | N/A | Aligned | Checks the exact setup error and absence of setup services, plus separate seal/open service requirements on the resulting schema. |
| `tests/types/group-worker.ts` | `public-testing` | Aligned | N/A | Aligned | Checks required group, storage, and provider services and construction-time ownership of concurrency and reserve. |
| `tests/types/groups.ts` | `public-testing` | Aligned | N/A | Aligned | Checks complete handlers, per-alias payloads, decode and invocation requirements, and rejection of unmapped domain errors. |
| `tests/types/identity-effect.ts` | `public-testing` | Aligned | N/A | Aligned | Checks exact `InvalidOperationId` and no service requirement; runtime laziness is covered separately. |
| `tests/types/job-constructor.ts` | `public-testing` | Aligned | N/A | Aligned | Checks literal versions, optional-to-default version typing, exact constructor failure, immutability, and absence of routing and production. |
| `tests/types/lifecycle.ts` | `public-testing` | Aligned | N/A | Aligned | Checks port/reconciliation signatures and an inferred retained provider error; does not execute reconciliation or prove fencing. |
| `tests/types/operators.ts` | `public-testing` | Aligned | N/A | Aligned | Checks expected-version input and redrive decode requirements; error checks are assignability bounds rather than exact unions. |
| `tests/types/persistence-names.ts` | `public-testing` | Aligned | N/A | Aligned | Checks removal of old persistence names and construction of the replacement error; does not assert how storage failures are mapped. |
| `tests/types/producer-binding.ts` | `public-testing` | Aligned | N/A | Aligned | Checks fixed/selectable routing and correlated inputs across all three methods, plus selected service and explicit transaction error types. |
| `tests/types/producer-bindings.ts` | `public-testing` | Aligned | N/A | Aligned | Checks exact ambient encoding requirements, closed slots, whole-policy overrides, and removal of job-level enqueue. |
| `tests/types/producer-setup.ts` | `public-testing` | Aligned | N/A | Aligned | Checks the exact setup error union and no required services, preserving literal operation and bound job types. |
| `tests/types/repair-operators.ts` | `public-testing` | Aligned | N/A | Aligned | Checks complete decoded replacement data and independent retention of encoder and decoder requirements; no durable repair behavior is asserted. |
| `tests/types/retry-policy.ts` | `public-testing` | Aligned | N/A | Aligned | Checks durable retry builders, removed fields, absolute UTC bounds, and the absence of an Unknown code. |
| `tests/types/schedule.ts` | `public-testing` | Aligned | N/A | Aligned | Checks the read-only queue API, provider requirement after Layer composition, and assignability to bounded public errors. |
| `tests/types/worker.ts` | `public-testing` | Aligned | N/A | Aligned | Checks construction and polling composition, bounded drain errors, and absent handler authority; does not prove execution or shutdown behavior. |

### .opencode/

| File | Slice | Architecture | Observability | Error handling | Notes |
| --- | --- | --- | --- | --- | --- |
| `.opencode/traits/OpenCodeLanguageModel.ts` | `repo-tooling` | Needs work | Pending | Needs work | F1: request transport hits the OS argument limit; live service tracing and cancellation were not verified. |

### Repository root

| File | Slice | Architecture | Observability | Error handling | Notes |
| --- | --- | --- | --- | --- | --- |
| `traits.ts` | `repo-tooling` | Needs work | N/A | Aligned | F12: the lockfile glob excludes authored TypeScript; configuration remains typed and this module owns no telemetry. |
| `vitest.config.ts` | `repo-tooling` | Pending | N/A | N/A | Project patterns were checked statically; Vitest discovery and browser startup were not run. The file only declares routing for tests. |

### ai-docs/

| File | Slice | Architecture | Observability | Error handling | Notes |
| --- | --- | --- | --- | --- | --- |
| `ai-docs/src/01_services/10_services-and-layers.ts` | `repo-tooling` | Aligned | Needs work | Needs work | F2–F3: dependency injection is sound; the named span receives the raw defect, and malformed store output loses commit knowledge. |
| `ai-docs/src/01_services/20_module-consumption.ts` | `repo-tooling` | Needs work | N/A | N/A | F4: the import guidance names unavailable APIs; this file only aliases a Layer and owns no telemetry or recovery. |
| `ai-docs/src/01_services/30_layer-composition.ts` | `repo-tooling` | Aligned | N/A | Aligned | Shared Layer identity and unresolved requirements are explicit; the composition owns no telemetry. |
| `ai-docs/src/01_services/40_library-layer-design.ts` | `repo-tooling` | Aligned | N/A | Aligned | The guide preserves provider replacement, resource ownership and setup failures; it defines no telemetry boundary. |
| `ai-docs/src/01_services/50_password-session.ts` | `repo-tooling` | Needs work | Pending | Pending | F4: the former auth modules are absent, so the HTTP example’s telemetry and response failures cannot be traced in this repo. |
| `ai-docs/src/02_modeling/10_schema-tagged-match.ts` | `repo-tooling` | Aligned | N/A | Aligned | Schema decoding preserves a typed failure and matching is exhaustive; there is no telemetry boundary. |
| `ai-docs/src/03_errors/10_errors-and-causes.ts` | `repo-tooling` | Needs work | Pending | Needs work | F4–F5: the sanitizer import is absent and the mapper drops valid commit metadata; the sanitizer’s actual Cause handling cannot be verified here. |
| `ai-docs/src/04_observability/10_operation-observability.ts` | `repo-tooling` | Needs work | Aligned | Aligned | F6: the export is an Effect of a Layer; the installed handler retained `Retry` and ended its own span safely. |
| `ai-docs/src/05_resources/10_resources-interruption-secrets.ts` | `repo-tooling` | Aligned | N/A | Pending | Secret cleanup and child lifetime are scoped; the declared lease adapter lacks an acquisition deadline and interruption cleanup contract. No telemetry is owned. |
| `ai-docs/src/06_persistence/10_mutation-boundaries.ts` | `repo-tooling` | Aligned | N/A | Needs work | F7: interruption during a commit can leave only `Interrupt`; the example owns transaction lifecycle, not telemetry. |
| `ai-docs/src/07_transport/10_wire-errors.ts` | `repo-tooling` | Aligned | N/A | Needs work | F8: safe wire projection exists, but an allowed unknown commit becomes generic unavailability; no telemetry is emitted. |
| `ai-docs/src/08_style/10_visible-code-and-modules.ts` | `repo-tooling` | Aligned | N/A | Needs work | F9: the recommended mutation example turns a known conflict into unavailability; it owns no telemetry. |
| `ai-docs/src/09_testing/10_testing-and-review.ts` | `repo-tooling` | Aligned | Aligned | Needs work | F10: the review checklist covers privacy, but the conflict oracle accepts a mixed cause with a defect. |
| `ai-docs/src/10_boundaries/10_external-time-regex.ts` | `repo-tooling` | Aligned | N/A | Needs work | F11: the parser models every throw as provider unavailability; these adapters own no telemetry. |
| `ai-docs/src/fixtures/Auth.ts` | `repo-tooling` | Aligned | N/A | Needs work | F8: the fixture admits two representations of an unknown commit; it defines contracts and emits no telemetry. |

### apps/playground-worker/

| File | Slice | Architecture | Observability | Error handling | Notes |
| --- | --- | --- | --- | --- | --- |
| `apps/playground-worker/alchemy.run.ts` | `playground-host` | Aligned | N/A | Aligned | Stack composes the Worker and outputs; runtime telemetry belongs to the Worker. |
| `apps/playground-worker/build/Assets.ts` | `playground-host` | Aligned | N/A | Aligned | Build-only staging, content hashes and explicit header-budget failure; no runtime signal. |
| `apps/playground-worker/build/Build.ts` | `playground-host` | Aligned | N/A | Aligned | Launches a separate local build host with synthetic configuration and publishes its pointer after success; no app telemetry boundary. |
| `apps/playground-worker/build/NativeBuild.ts` | `playground-host` | Aligned | Aligned | Needs work | Records asset, binding and teardown evidence; post-readiness requests can prevent teardown (F6). |
| `apps/playground-worker/src/HandlerRegistry.ts` | `playground-host` | Aligned | N/A | N/A | Inert catalog projection and handler-layer re-export; no operation or failure policy. |
| `apps/playground-worker/src/OriginPolicy.ts` | `playground-host` | Aligned | N/A | Aligned | Pure, shared origin policy; malformed configured origins fail closed without a signal. |
| `apps/playground-worker/src/Worker.ts` | `playground-host` | Aligned | Needs work | Needs work | Owns dispatch and response generation; missing completion signal, cancellation collapse, pathname guard gap and late rotation validation (F1–F3, F5). |
| `apps/playground-worker/src/assets/StaticAssets.ts` | `playground-demo` | Aligned | N/A | Aligned | Build/local asset adapter; no owned application telemetry. Checked method handling, reserved-path misses, HEAD, and dashboard CSP presence. |
| `apps/playground-worker/src/cloudflare/Configuration.ts` | `playground-host` | Aligned | Pending | Needs work | Binding capture acquires no event resources; pinned Alchemy secret-binding handling was not verified, and rotation is accepted as unchecked text (F5). |
| `apps/playground-worker/src/cloudflare/DurableWake.ts` | `playground-host` | Aligned | Needs work | Needs work | Owns the alarm and checkpoint; mixed causes are reduced to cancellation before the native sink (F4). |
| `apps/playground-worker/src/cloudflare/WakeCycle.ts` | `playground-host` | Aligned | N/A | Aligned | Bounded drain helper used by qualification callers; no separate signal beyond the caller and library drain. |
| `apps/playground-worker/src/demo/Http.ts` | `playground-demo` | Needs work | Needs work | Aligned | The evidence gate is sound, but it runs after the pointer has switched; HTTP completion belongs at the outer Worker (F1, X1). |
| `apps/playground-worker/src/demo/Manager.ts` | `playground-demo` | Needs work | Needs work | Needs work | Publication precedes showcase readiness, and public reads take an unnecessary write lock (F1, F3, X1). |
| `apps/playground-worker/src/demo/RepairShowcase.ts` | `playground-demo` | Aligned | Needs work | Needs work | Trusted authority is separate from HTTP; an unresolved or rejected admission can keep a generation unready without a distinct signal (F2). |
| `apps/playground-worker/src/demo/Schema.ts` | `playground-demo` | Aligned | N/A | N/A | SQL proposal only; migration execution, reporting, and failure handling belong to its runner. |
| `apps/playground-worker/src/demo/Traffic.ts` | `playground-demo` | Aligned | N/A | N/A | Pure deterministic generator over persisted sequence values; no I/O or modeled failure. |
| `apps/playground-worker/src/execution/Application.ts` | `playground-host` | Aligned | N/A | N/A | Inert composition for the shared registrar used by execution probes; no independent sink or recovery decision. |
| `apps/playground-worker/src/execution/Event.ts` | `playground-host` | Aligned | Pending | Aligned | Same-client event scope and finite client settings; effective tracer policy and SQL-child export payloads were not verified. |
| `apps/playground-worker/src/execution/Executor.ts` | `playground-host` | Aligned | Aligned | Aligned | One bounded production pass; library drain owns its signals, and deadline failure stays distinct from a durable outcome. |
| `apps/playground-worker/src/execution/PostgreSqlProvider.ts` | `playground-host` | Aligned | Aligned | Aligned | Commits bounded synthetic ledger evidence before returning modeled outcomes; handler and worker own attempt signals. |
| `apps/playground-worker/src/execution/RepairReconciliation.ts` | `playground-host` | Aligned | Aligned | Aligned | Bounded locked maintenance records audit evidence and leaves job lifecycle writes to the library. |
| `apps/playground-worker/src/live/SandboxLive.ts` | `playground-demo` | Aligned | Needs work | Needs work | Authority failures masquerade as expiry, and the next alarm can miss an ACK deadline (F4, F5). |
| `apps/playground-worker/src/persistence/LegacyJobsV1.ts` | `playground-commands` | Aligned | N/A | N/A | Historical job DDL matched three mappings in a local probe; this generator owns no runtime signals or recovery. |
| `apps/playground-worker/src/persistence/LegacyOperatorsV4.ts` | `playground-maintenance` | Aligned | N/A | Pending | Frozen DDL generator; no telemetry boundary. Checksums matched; PostgreSQL constraint matching and rollback were not exercised. |
| `apps/playground-worker/src/persistence/MigrationRegistry.ts` | `playground-maintenance` | Aligned | N/A | Aligned | Explicit setup owns execution and transaction errors; descriptor generation has no operational signal of its own. |
| `apps/playground-worker/src/persistence/NativeTransaction.ts` | `playground-authority` | Aligned | Needs work | Aligned | The native client owns transaction controls; the Cause wrapper runs after native span completion. |
| `apps/playground-worker/src/persistence/SyntheticTenantBackfill.ts` | `playground-maintenance` | Aligned | Needs work | Aligned | Runs in the caller’s migration transaction; invalid evidence fails closed, but skipped rows are invisible to setup. |
| `apps/playground-worker/src/persistence/authority/CommandRows.ts` | `playground-authority` | Aligned | N/A | Aligned | Pure boundary decoding; validates integers before conversion and distinguishes missing from malformed receipts. |
| `apps/playground-worker/src/persistence/authority/CommandTables.ts` | `playground-authority` | Aligned | N/A | N/A | Query declarations share physical names with the migration owner and execute no SQL themselves. |
| `apps/playground-worker/src/persistence/authority/LocalPrivateSchema.ts` | `playground-authority` | Aligned | N/A | Pending | Inert additive DDL; the v3 constraint replacement and retained-row behavior were inspected but not run on PostgreSQL. |
| `apps/playground-worker/src/persistence/authority/PostgreSqlAuthority.ts` | `playground-authority` | Needs work | Pending | Needs work | Fresh admission can journal a stale generation; writes lack a final expiry check; app SQL span output was not captured. |
| `apps/playground-worker/src/persistence/authority/PostgreSqlOperatorTransactions.ts` | `playground-authority` | Needs work | Pending | Needs work | Operator writes recheck expiry, but separate admission does not; the SQL mapper can flatten mixed causes; span output was not captured. |
| `apps/playground-worker/src/persistence/authority/PostgreSqlRepairTransactions.ts` | `playground-authority` | Aligned | Pending | Needs work | Separates trusted seed authority and checks expiry in both phases; direct SQL mapping can flatten mixed causes; span output was not captured. |
| `apps/playground-worker/src/persistence/authority/PrivateMode.ts` | `playground-authority` | Aligned | N/A | N/A | Trusted configuration supplies the mode; the module computes limits without I/O or failure handling. |
| `apps/playground-worker/src/persistence/authority/Schema.ts` | `playground-authority` | Aligned | N/A | Aligned | Inert DDL with identifier validation on the trusted setup path; the receipt FK text was checked locally. |
| `apps/playground-worker/src/persistence/authority/TransactionControls.ts` | `playground-authority` | Aligned | N/A | Aligned | Translates native SQL control uncertainty reason by reason, retaining other cause reasons; emits no telemetry. |
| `apps/playground-worker/src/persistence/commands/OperatorPersistence.ts` | `playground-maintenance` | Aligned | Pending | Aligned | Keeps mutation and exact receipt lookup distinct; only singly classified storage uncertainty becomes `OutcomeUnknown`. Named spans were inspected, but emitted records were not captured. |
| `apps/playground-worker/src/persistence/commands/OperatorSchema.ts` | `playground-maintenance` | Aligned | N/A | Pending | Frozen app-owned v4 DDL fragment; no telemetry boundary. PostgreSQL constraint enforcement was not exercised. |
| `apps/playground-worker/src/persistence/commands/OperatorSource.ts` | `playground-maintenance` | Aligned | N/A | Aligned | Private validation helper under the repair operation; bounds and copies artifacts and returns typed refusals. |
| `apps/playground-worker/src/persistence/commands/OperatorTransactions.ts` | `playground-maintenance` | Aligned | N/A | Aligned | Declarative transaction port and receipt schema; the adapter owns instrumentation and commit handling. |
| `apps/playground-worker/src/persistence/commands/Persistence.ts` | `playground-commands` | Aligned | Aligned | Aligned | Named scenario/reset operations, scoped receipt validation, and no mutation replay after uncertainty. |
| `apps/playground-worker/src/persistence/commands/RepairPersistence.ts` | `playground-commands` | Aligned | N/A | Aligned | Ordinary and synthetic authority use separate ports; uncertainty and mixed causes remain distinct. HTTP completion belongs to the caller. |
| `apps/playground-worker/src/persistence/commands/RepairSchema.ts` | `playground-commands` | Aligned | N/A | Needs work | App-owned additive DDL; the historical receipt guard omits the timestamp used in backfill. DDL owns no telemetry. |
| `apps/playground-worker/src/persistence/commands/RepairSource.ts` | `playground-commands` | Aligned | N/A | Aligned | Bounds input, checks scoped evidence, and maps expected validation failures; helper-level telemetry is unnecessary. |
| `apps/playground-worker/src/persistence/commands/RepairTransactions.ts` | `playground-commands` | Aligned | N/A | Aligned | App-owned port separates trusted capability and models control failures; port declarations emit no signals. |
| `apps/playground-worker/src/persistence/commands/Transactions.ts` | `playground-commands` | Aligned | N/A | Aligned | Keeps transaction ownership and callback requirements explicit; port declarations emit no signals. |
| `apps/playground-worker/src/persistence/read/Queries.ts` | `playground-maintenance` | Aligned | N/A | Needs work | Pure, scoped SQL construction; a history key built from a valid request ID can exceed the signed cursor’s wire limit. |
| `apps/playground-worker/src/persistence/read/SchemaProposal.ts` | `playground-maintenance` | Aligned | N/A | Aligned | Proposal only, with no executable caller or telemetry boundary; validates trusted identifiers before generating SQL. |
| `apps/playground-worker/src/providers/FakeProvider.ts` | `playground-host` | Aligned | N/A | Aligned | Typed failure port and explicitly mock observation; no sink. |
| `apps/playground-worker/src/providers/FakeProviderLayer.ts` | `playground-host` | Aligned | Aligned | Aligned | Fresh bounded in-memory ledger per acquisition; mock evidence is labeled and identity conflicts are modeled. |
| `apps/playground-worker/src/scenarios/Definitions.ts` | `playground-demo` | Aligned | N/A | Aligned | Lazy catalog and Layer assembly with typed setup failures; no owned runtime telemetry. |
| `apps/playground-worker/src/scenarios/Fixtures.ts` | `playground-demo` | Aligned | N/A | Aligned | Strictly decoded synthetic DTOs; fail-fast on invalid authored fixtures, with no runtime telemetry boundary. |
| `apps/playground-worker/src/scenarios/Handlers.ts` | `playground-demo` | Aligned | Pending | Aligned | Exhaustive typed mapping preserves mixed causes; serialized output from the application spans was not verified. |
| `apps/playground-worker/src/scenarios/Plan.ts` | `playground-demo` | Aligned | Pending | Aligned | Bounded planning with stable identities and joined enqueue; serialized planner-span output was not verified. |
| `apps/playground-worker/src/scenarios/PrivateDocument.ts` | `playground-demo` | Aligned | N/A | Aligned | Key and codec adapter with bounded typed errors; job-level observation belongs to the caller. |
| `apps/playground-worker/src/scenarios/PrivateTraffic.ts` | `playground-demo` | Aligned | Aligned | Aligned | Uses planner/job signals and an atomic application audit; SQL failures propagate inside the caller-owned transaction. |
| `apps/playground-worker/src/server/HttpApplication.ts` | `playground-http` | Aligned | Needs work | Needs work | Owns admission and dispatch; response mapping loses diagnostic distinctions (F2, X1). |
| `apps/playground-worker/src/server/Services.ts` | `playground-http` | Aligned | N/A | N/A | Layer composition only; no operation execution or error translation. |
| `apps/playground-worker/src/server/commands/GuardedScenarios.ts` | `playground-http` | Needs work | Aligned | Needs work | Named operation spans and scoped checks; receipt authorization invokes a mutating authority operation (F1). |
| `apps/playground-worker/src/server/commands/HttpCommands.ts` | `playground-http` | Aligned | Needs work | Needs work | Strict DTOs and correct 200/202 split; fallback loses failure classification (F2, X1). |
| `apps/playground-worker/src/server/commands/HttpRepairs.ts` | `playground-http` | Aligned | Needs work | Needs work | Separates mutations from receipt dispatch and preserves 200/202; fallback loses failure classification (F2, X1). |
| `apps/playground-worker/src/server/live/PostCommit.ts` | `playground-http` | Aligned | Needs work | Needs work | Bounded app-owned hint; defects can escape the best-effort boundary (F3). |
| `apps/playground-worker/src/server/live/Upgrade.ts` | `playground-http` | Aligned | Needs work | Needs work | Preserves native 101; collapses typed authority failure and defects (F2, F4, X1). |
| `apps/playground-worker/src/server/read/CursorCodec.ts` | `playground-http` | Aligned | N/A | Aligned | Key supplied by the app; canonical signed cursor codec has no independent telemetry boundary. |
| `apps/playground-worker/src/server/read/HttpRead.ts` | `playground-http` | Aligned | Needs work | Needs work | Strict parameter handling and safe JSON; loses failure classification (F2, X1). |
| `apps/playground-worker/src/server/read/JobDetailsProjection.ts` | `playground-http` | Aligned | N/A | Aligned | Encoded-side projection with bounded unavailable reasons; no independent telemetry boundary. |
| `apps/playground-worker/src/server/read/NativeReadDatabase.ts` | `playground-http` | Aligned | Needs work | Pending | Uses the supplied SQL client; flattens SQL diagnostics (F2); mixed-cause behavior at this adapter was not runtime-qualified. |
| `apps/playground-worker/src/server/read/PostgreSqlRead.ts` | `playground-http` | Aligned | Needs work | Aligned | Scoped bounded reads and output validation; query, timeout and decode failures lack distinct safe telemetry (F2). |
| `apps/playground-worker/tests/cloudflare/WakeCycle.test.ts` | `playground-host` | Aligned | N/A | Aligned | Mock storage exercises helper deadlines, prearming and scope closure; no platform or telemetry claim. |
| `apps/playground-worker/tests/demo/Traffic.test.ts` | `playground-demo` | Aligned | N/A | N/A | Determinism and profile bounds; no telemetry or failure-path subject. Equivalent assertions ran in a standalone probe. |
| `apps/playground-worker/tests/details-integration/PrivateAdmission.test.ts` | `playground-http` | Aligned | N/A | Aligned | Denial and service-dispatch negative control; no telemetry assertion. |
| `apps/playground-worker/tests/integration/ActionableProbe.ts` | `playground-http` | Aligned | N/A | Aligned | Independent production service scopes for contention; no telemetry assertion. |
| `apps/playground-worker/tests/integration/Admit.ts` | `playground-http` | Aligned | N/A | Aligned | Fixture uses public enqueue and app-owned association writes in one transaction; no telemetry assertion. |
| `apps/playground-worker/tests/integration/Build.ts` | `playground-http` | Aligned | Aligned | Aligned | Bounded build children, step logs and artifact-byte evidence. |
| `apps/playground-worker/tests/integration/DemoCounterProbe.ts` | `playground-http` | Aligned | Aligned | Aligned | Local diagnostic distinguishes driver representation and Effect failure kind. |
| `apps/playground-worker/tests/integration/EventSqlBounds.ts` | `playground-http` | Aligned | Aligned | Aligned | Asserts no replay, bounded SQL failures and session release; explicitly leaves network blackhole behavior unqualified. |
| `apps/playground-worker/tests/integration/Local.ts` | `playground-http` | Aligned | Aligned | Aligned | Isolated host environment and startup/cleanup evidence; inspected launcher supplies an outer process deadline. |
| `apps/playground-worker/tests/integration/NativeDrizzleOperators.ts` | `playground-http` | Needs work | N/A | Needs work | Uses the excluded transaction owner for positive qualification and erases the rollback marker (F5, X2); no telemetry assertion. |
| `apps/playground-worker/tests/integration/NativeHostQualification.ts` | `playground-http` | Aligned | Aligned | Aligned | Checks real host admission, socket readiness, generation and response status. |
| `apps/playground-worker/tests/integration/OperatorProbe.ts` | `playground-http` | Aligned | N/A | Aligned | Synthetic post-commit loss and separate exact lookup; no HTTP or telemetry assertion in the probe. |
| `apps/playground-worker/tests/integration/QuotaProbe.ts` | `playground-http` | Aligned | N/A | Aligned | Checks durable admission, rollback and no additional write on replay; no telemetry assertion. |
| `apps/playground-worker/tests/integration/React.ts` | `playground-http` | Aligned | Aligned | Aligned | Browser, HTTP and database oracles cover distinct facts: acknowledgment, execution and reconnect. |
| `apps/playground-worker/tests/integration/RefreshSeed.ts` | `playground-http` | Aligned | N/A | Aligned | Transactional fixture uses public enqueue; no telemetry assertion. |
| `apps/playground-worker/tests/integration/RepairHistorical.ts` | `playground-http` | Aligned | Aligned | Aligned | Staged evidence checks historical data and exact receipt retention after source removal. |
| `apps/playground-worker/tests/integration/RepairPg.ts` | `playground-http` | Aligned | Aligned | Aligned | Scoped PG qualification with bounded failure metadata and stage receipts. |
| `apps/playground-worker/tests/integration/SchemaEntry.ts` | `playground-http` | Aligned | N/A | N/A | Migration re-export only; no execution, telemetry or error handling. |
| `apps/playground-worker/tests/integration/SyntheticCorrection.ts` | `playground-http` | Aligned | N/A | Aligned | Owned fixture uses transactional public enqueue and the real payload codec; no telemetry assertion. |
| `apps/playground-worker/tests/integration/TestWorker.ts` | `playground-http` | Aligned | Aligned | Aligned | Owns native-host readiness and attempts teardown through nested finalizers. |
| `apps/playground-worker/tests/live/NativeLiveUnit.ts` | `playground-demo` | Needs work | N/A | N/A | Mocked close leaves the socket eligible for later sends, creating an impossible viewer state (F6); no telemetry or error-policy ownership. |
| `apps/playground-worker/tests/live/SandboxLive.test.ts` | `playground-demo` | Aligned | N/A | Needs work | The combined ACK/overflow case relies on a second close of the same socket (F6); no telemetry assertions. |
| `apps/playground-worker/tests/native/Application.test.ts` | `playground-host` | Aligned | Pending | Pending | Native fixtures assert closure and wake cancellation; stored-log delivery and whether the interrupted query had reached PostgreSQL remain unverified. |
| `apps/playground-worker/tests/native/ApplicationStack.ts` | `playground-host` | Aligned | N/A | N/A | Composes the production Worker with a separate diagnostic host; no fault or signal policy. |
| `apps/playground-worker/tests/native/CapnpRuntime.ts` | `playground-host` | Aligned | Aligned | Aligned | Read-only graph oracle emits hashes and fails on compiler inclusion; installed graph was not exercised. |
| `apps/playground-worker/tests/native/Concurrency.test.ts` | `playground-host` | Aligned | N/A | Aligned | Exercises overlapping HTTP and WebSocket admission with bounded waits and socket teardown; no telemetry oracle. |
| `apps/playground-worker/tests/native/LifecycleHost.ts` | `playground-host` | Aligned | Pending | Aligned | Reuses the production event and wake adapters; native log delivery and canary exclusion were not verified. |
| `apps/playground-worker/tests/native/Observation.test.ts` | `playground-host` | Aligned | Aligned | Aligned | Reads native callback evidence and restores the fixture-owned relation in `finally`; this is callback evidence, not stored platform logs. |
| `apps/playground-worker/tests/native/ObservationClient.ts` | `playground-host` | Aligned | Aligned | Aligned | Bounded fixture HTTP transport checks status and strictly decodes observations. |
| `apps/playground-worker/tests/native/ObservationStack.ts` | `playground-host` | Aligned | N/A | N/A | Registers only the fixture Worker; no independent fault or signal policy. |
| `apps/playground-worker/tests/native/ObservedWorker.ts` | `playground-host` | Aligned | Aligned | Aligned | Reuses production dispatch and confines the diagnostic RPC to the test Worker. |
| `apps/playground-worker/tests/native/Public.test.ts` | `playground-host` | Aligned | N/A | Aligned | Asserts public admission and durable demo completion; no telemetry oracle. |
| `apps/playground-worker/tests/native/QueueObservation.ts` | `playground-host` | Aligned | Aligned | Aligned | Captures fixture-scoped callback counters and native status, retaining the registered handler and retry options. |
| `apps/playground-worker/tests/operators/Cookies.test.ts` | `playground-maintenance` | Aligned | N/A | Aligned | HTTP-level assertions exercise origin and cookie decisions; this is not a telemetry suite. |
| `apps/playground-worker/tests/operators/MigrationHistory.test.ts` | `playground-maintenance` | Aligned | N/A | Aligned | Pins historical bytes and checks invalid configuration rejection; this is not a telemetry suite. |
| `apps/playground-worker/tests/operators/OperatorHttp.test.ts` | `playground-maintenance` | Aligned | N/A | Needs work | Tests the command boundary; the body-limit case also fails schema validation, so it cannot detect removal of the byte cap. No telemetry assertions apply. |
| `apps/playground-worker/tests/operators/OperatorSource.test.ts` | `playground-maintenance` | Aligned | N/A | Aligned | Exercises real codec and catalog validation with controlled keys; this is not a telemetry suite. |
| `apps/playground-worker/tests/repairs/Assets.test.ts` | `playground-commands` | Pending | N/A | Aligned | Staging and header assertions reviewed; built assets and native runtime unavailable. No telemetry assertions. |
| `apps/playground-worker/tests/repairs/Authority.test.ts` | `playground-authority` | Aligned | N/A | Aligned | Synthetic driver covers admission and receipt branches; it is not evidence of PostgreSQL locking or timing. |
| `apps/playground-worker/tests/repairs/AuthorityCause.test.ts` | `playground-authority` | Aligned | N/A | Needs work | The parameterized HTTP check routes both cases through issue, so it never observes the describe response. |
| `apps/playground-worker/tests/repairs/Fixtures.ts` | `playground-commands` | Aligned | N/A | N/A | Synthetic fixture data; no telemetry or failure protocol of its own. |
| `apps/playground-worker/tests/repairs/Legacy.test.ts` | `playground-commands` | Aligned | N/A | Aligned | Covers refusal of fresh legacy redrive, historical lookup without replay, and mixed causes; no telemetry assertions. |
| `apps/playground-worker/tests/repairs/NativeTransaction.test.ts` | `playground-authority` | Aligned | N/A | Aligned | Synthetic controls assert exact body and cleanup reasons, acknowledged rollback, and no replay; no telemetry assertion. |
| `apps/playground-worker/tests/repairs/Persistence.test.ts` | `playground-commands` | Aligned | N/A | Needs work | The confirmation test lets a changed command reuse an admitted ID; the historical stub also supplies a placeholder digest. No telemetry assertions. |
| `apps/playground-worker/tests/repairs/PortContracts.ts` | `playground-commands` | Aligned | N/A | Pending | Static assertions target exact error and callback types; the playground typecheck was not run. No telemetry assertions. |
| `apps/playground-worker/tests/repairs/PortFailures.test.ts` | `playground-commands` | Aligned | N/A | Aligned | Recording driver asserts typed failures and transaction control; it does not establish PostgreSQL durability or emitted telemetry. |
| `apps/playground-worker/tests/repairs/PostgreSqlQualification.ts` | `playground-authority` | Aligned | N/A | Pending | Isolated qualification schema and real adapter entrypoints; PostgreSQL execution and cleanup were not run. |
| `apps/playground-worker/tests/repairs/PostgreSqlSetup.test.ts` | `playground-authority` | Aligned | N/A | Aligned | Recording fixture checks migration sequencing and cleanup calls; it does not claim PostgreSQL DDL or rollback behavior. |
| `apps/playground-worker/tests/repairs/Reconciliation.test.ts` | `playground-authority` | Aligned | N/A | Aligned | Pure tests cover chain transitions and refusals; no transaction or telemetry boundary. |
| `apps/playground-worker/tests/repairs/RuntimeValidation.test.ts` | `playground-commands` | Aligned | N/A | Aligned | Cursor and crypto cases assert bounded failures without defects; no telemetry assertions. |
| `apps/playground-worker/tests/repairs/Source.test.ts` | `playground-commands` | Aligned | N/A | Aligned | Exercises input bounds, source evidence, correction invariants, and invalid artifacts; no telemetry assertions. |
| `apps/playground-worker/tests/repairs/SyntheticCorrection.test.ts` | `playground-commands` | Aligned | N/A | Aligned | Exercises authenticated envelopes, refusal paths, and projected output; no telemetry assertions. |
| `apps/playground-worker/tests/repairs/TransactionControls.test.ts` | `playground-authority` | Aligned | N/A | Aligned | Asserts SQL control translation and retention of other mixed-cause reasons; no telemetry boundary. |
| `apps/playground-worker/tests/scenarios/CommandRows.test.ts` | `playground-demo` | Aligned | N/A | Aligned | Asserts typed failures and distinguishes malformed persisted rows from absence; no telemetry assertions. |
| `apps/playground-worker/tests/scenarios/Scenarios.test.ts` | `playground-demo` | Aligned | N/A | Aligned | Exercises real schemas, handlers, and lifecycle functions with controlled ports; no telemetry assertions. |
| `apps/playground-worker/tests/scenarios/Setup.ts` | `playground-demo` | Aligned | N/A | N/A | Shared test Effect boundary; no production telemetry or error policy. |
| `apps/playground-worker/tests/scenarios/SetupGraph.test.ts` | `playground-demo` | Aligned | N/A | N/A | Tests lazy construction and shared identity; no telemetry or failure-path subject. |
| `apps/playground-worker/tests/scenarios/Types.ts` | `playground-demo` | Aligned | N/A | Needs work | The key-requirement assertion reads an explicit annotation and can miss the regression it claims to catch (F7); compile-only, no telemetry. |

### apps/playground/

| File | Slice | Architecture | Observability | Error handling | Notes |
| --- | --- | --- | --- | --- | --- |
| `apps/playground/build.ts` | `playground-ui` | Needs work | Aligned | Aligned | F6: the three builds share a stylesheet destination; Vite reports diagnostics and build rejection stops the sequence. |
| `apps/playground/src/Assets.d.ts` | `playground-ui` | Aligned | N/A | N/A | Compile-time CSS declaration; no runtime operation or failure path. |
| `apps/playground/src/Client.ts` | `playground-state` | Aligned | Needs work | Aligned | Bootstrap hands off to the mounted scope; terminal browser failures have no bounded diagnostic (F7). |
| `apps/playground/src/features/jobs/Adapter.ts` | `playground-state` | Aligned | N/A | Aligned | Typed, credential-free browser port; owns no execution or telemetry. |
| `apps/playground/src/features/jobs/Atoms.ts` | `playground-state` | Needs work | N/A | Needs work | State publication and reconciliation have authority and revision gaps (F2–F5); telemetry belongs at the browser boundaries. |
| `apps/playground/src/features/jobs/Dashboard.stylex.ts` | `playground-ui` | Needs work | N/A | N/A | F5: selected layout reserves an unused desktop column; presentation only. |
| `apps/playground/src/features/jobs/DashboardClasses.ts` | `playground-ui` | Aligned | N/A | N/A | Adapts semantic selectors to StyleX classes; no operation or failure boundary. |
| `apps/playground/src/features/jobs/Design.ts` | `playground-ui` | Aligned | N/A | N/A | The table uses the icon and label helpers; the date formatter has no caller in this snapshot. |
| `apps/playground/src/features/jobs/FormAtoms.ts` | `playground-state` | Aligned | N/A | Aligned | Private field registries have layout revocation and subscription disposal; no telemetry boundary. |
| `apps/playground/src/features/jobs/OperatorControls.stylex.ts` | `playground-ui` | Aligned | N/A | N/A | Operator-control presentation only. |
| `apps/playground/src/features/jobs/OperatorEligibility.ts` | `playground-state` | Aligned | N/A | Aligned | Pure, exhaustive UI eligibility; the server retains final authority, and the helper emits no telemetry. |
| `apps/playground/src/features/jobs/RetryTime.ts` | `playground-state` | Aligned | N/A | N/A | Pure formatting of validated timestamps; no I/O or telemetry boundary; direct helper probe passed. |
| `apps/playground/src/features/jobs/Runtime.ts` | `playground-state` | Needs work | N/A | Needs work | Scoped resources, but the live-to-authority handoff can strand demo recovery (F1); browser diagnostics belong at bootstrap and live transport. |
| `apps/playground/src/features/jobs/StatsChart.stylex.ts` | `playground-ui` | Aligned | N/A | N/A | Chart layout and theme-backed state dots; no operation or failure boundary. |
| `apps/playground/src/features/jobs/details/JobDetailsDrawer.stylex.ts` | `playground-ui` | Aligned | N/A | N/A | The drawer owns its fixed layout and backdrop; nested popover layering is covered by F4. |
| `apps/playground/src/features/jobs/details/JobDetailsPage.stylex.ts` | `playground-ui` | Aligned | N/A | N/A | Responsive detail and slot layout only. |
| `apps/playground/src/features/jobs/details/JobOverview.stylex.ts` | `playground-ui` | Aligned | N/A | N/A | Overview and badge presentation only. |
| `apps/playground/src/features/jobs/details/JobRelatedJobs.stylex.ts` | `playground-ui` | Aligned | N/A | N/A | Related-job list and link presentation only. |
| `apps/playground/src/features/jobs/details/JobTimeline.stylex.ts` | `playground-ui` | Aligned | N/A | N/A | Timeline presentation only. |
| `apps/playground/src/features/jobs/details/Navigation.ts` | `playground-ui` | Needs work | N/A | Needs work | F1–F2: list URL and history restoration disagree with what navigation records; no telemetry-owned operation. |
| `apps/playground/src/features/jobs/details/PropertyGrid.stylex.ts` | `playground-ui` | Aligned | N/A | N/A | Property grid and focus styling only. |
| `apps/playground/src/features/jobs/payload/BrowserDocumentCrypto.ts` | `playground-ui` | Aligned | Aligned | Aligned | Local crypto boundary scopes raw key buffers and returns bounded failures without emitting key, plaintext, or provider diagnostics. |
| `apps/playground/src/features/jobs/payload/JobPayloadPanel.stylex.ts` | `playground-ui` | Aligned | N/A | N/A | Payload rendering styles; data access and failure handling belong to the component. |
| `apps/playground/src/features/jobs/repair/JobRepairPanel.stylex.ts` | `playground-ui` | Aligned | N/A | N/A | Repair dialog, editor, and feedback presentation only. |
| `apps/playground/src/features/jobs/repair/PayloadDiff.ts` | `playground-ui` | Aligned | N/A | Needs work | F3: a missing source payload bypasses the retained-tenant check; the preview has no telemetry boundary. |
| `apps/playground/src/integration/HttpClient.ts` | `playground-state` | Aligned | N/A | Needs work | Fetch and body share cancellation; failure DTO decoding is permissive (F6); no separate HTTP completion observer belongs in this adapter. |
| `apps/playground/src/live/BrowserLive.ts` | `playground-state` | Aligned | Needs work | Needs work | Owns socket and read lifetimes; terminal revocation stops demo discovery and exhausted reconnects are silent (F1, F7). |
| `apps/playground/src/ui/DateTime.stylex.ts` | `playground-ui` | Aligned | N/A | N/A | Timestamp, focus, and absent-state presentation only. |
| `apps/playground/src/ui/DateTimeFormat.ts` | `playground-ui` | Aligned | N/A | Aligned | Presentation-only time conversion; rejects unusable timestamps and preserves exact ISO milliseconds. |
| `apps/playground/src/ui/Pagination.stylex.ts` | `playground-ui` | Aligned | N/A | N/A | Pagination presentation; cursor behavior belongs to callers. |
| `apps/playground/src/ui/Popover.stylex.ts` | `playground-ui` | Needs work | N/A | N/A | F4: the timestamp popover stacks below the drawer that opened it; presentation only. |
| `apps/playground/src/ui/Primitives.stylex.ts` | `playground-ui` | Aligned | N/A | N/A | Shared control, focus, and motion presentation only. |
| `apps/playground/src/ui/Theme.stylex.ts` | `playground-ui` | Aligned | N/A | N/A | Shared design tokens and exhaustive state labels and colors; no runtime failure boundary. |
| `apps/playground/tests/HttpClient.browser.ts` | `playground-state` | Aligned | N/A | Aligned | Loopback proof checks cancellation, connection closure and no late render; receipt is test evidence, not application telemetry. |
| `apps/playground/tests/HttpClient.render.ts` | `playground-state` | Aligned | N/A | Aligned | Fixture observes the real fetch and body and drives interruption; no application telemetry. |
| `apps/playground/tests/HttpClient.test.ts` | `playground-state` | Aligned | N/A | Aligned | Real Effect cancellation and deadline paths with synthetic fetch; no telemetry assertions. |
| `apps/playground/tests/ScenarioBoundary.test.ts` | `playground-state` | Aligned | N/A | Aligned | Compares portable schemas with real worker definitions and asserts rejection cases; no telemetry boundary. |
| `apps/playground/tests/fixtures/BuildFixture.ts` | `playground-ui` | Aligned | Aligned | Aligned | Uses the canonical compiler, records input and output hashes, and propagates build or artifact failures to the harness. |
| `apps/playground/tests/fixtures/FixtureClient.ts` | `playground-ui` | Aligned | N/A | Aligned | Synthetic list/detail adapter with bounded request failures; no application telemetry responsibility. |
| `apps/playground/tests/fixtures/FixtureEntry.ts` | `playground-ui` | Aligned | N/A | N/A | Explicit test-only mount; no transport, authority, or independent failure mapping. |
| `apps/playground/tests/runtime/BrowserLive.test.ts` | `playground-state` | Aligned | N/A | Needs work | The expiry test claims admission-rejection coverage without exercising that branch (F8); no telemetry assertions. |
| `apps/playground/tests/runtime/RuntimeLive.test.ts` | `playground-state` | Aligned | N/A | Aligned | Exercises real runtime-to-list publication with controlled transitions; no telemetry assertions. |
| `apps/playground/tests/runtime/RuntimeScope.test.ts` | `playground-state` | Aligned | N/A | Aligned | Covers parent close, visibility and reconnect resource lifetimes; no telemetry assertions. |
| `apps/playground/tests/runtime/StateSlices.test.ts` | `playground-state` | Aligned | N/A | N/A | Registry isolation and subscription behavior only; no failure or telemetry contract under test. |
| `apps/playground/tests/ui/FormAtoms.browser.ts` | `playground-state` | Aligned | N/A | Aligned | Checks form isolation, relock and stale callbacks in Chromium; receipt is test evidence, not application telemetry. |
| `apps/playground/vite.config.ts` | `playground-ui` | Needs work | Aligned | Aligned | F6: output naming is shared across modes; the import guard fails the build and emits a module inventory on success. |

### apps/website/

| File | Slice | Architecture | Observability | Error handling | Notes |
| --- | --- | --- | --- | --- | --- |
| `apps/website/alchemy.run.ts` | `website` | Aligned | Pending | Needs work | Assets-only composition; effective Cloudflare telemetry settings unverified. Expected admission failures become defects (F3). |
| `apps/website/astro.config.ts` | `website` | Pending | N/A | N/A | Static build and extraction wiring traced; emitted CSS and redirects unverified. No request instrumentation or recovery boundary. |
| `apps/website/examples/docs/BillingWorker.ts` | `website-doc-examples` | Aligned | Aligned | Aligned | Installs the selected group on the same definition instance; uses worker telemetry and a stable delivery key. |
| `apps/website/examples/docs/CampaignDelivery.ts` | `website-doc-examples` | Aligned | Aligned | Aligned | Stable delivery IDs and separate commits match the documented partial-success and replay semantics. |
| `apps/website/examples/docs/DrizzleReportRequest.ts` | `website-doc-examples` | Aligned | Aligned | Aligned | Recording fixture verified query order, failure propagation, and receipt reads; CLI exposure is F1. |
| `apps/website/examples/docs/Migrations.ts` | `website-doc-examples` | Aligned | N/A | N/A | Host-owned DDL declares the report and receipt references; this file does not run migrations. |
| `apps/website/examples/docs/NodeReportFiles.ts` | `website-doc-examples` | Aligned | Aligned | Needs work | F5: temporary-directory cleanup can turn a committed file replacement into a job defect. |
| `apps/website/examples/docs/PostgreSqlReports.ts` | `website-doc-examples` | Needs work | Aligned | Needs work | F2/F4: the normal handoff assumes request evidence and immutable report contents that other example paths do not preserve. |
| `apps/website/examples/docs/ReceiptJob.ts` | `website-doc-examples` | Aligned | N/A | N/A | Declarative payload and job definition; no runtime observation or recovery policy. |
| `apps/website/examples/docs/ReceiptValidation.ts` | `website-doc-examples` | Aligned | N/A | Aligned | Decodes unknown input at the boundary and returns the typed schema failure; no observation boundary. |
| `apps/website/examples/docs/ReportOperators.ts` | `website-doc-examples` | Needs work | N/A | Needs work | F4: corrected redrive requires duplicate-effects confirmation but does not establish that the replacement can safely use its artifact key; telemetry belongs to the host. |
| `apps/website/examples/docs/ReportWorkflow.ts` | `website-doc-examples` | Needs work | Aligned | Needs work | F2/F4: standalone production and corrected redrive use the same generation handler despite different report-ownership prerequisites. |
| `apps/website/examples/docs/RunReports.ts` | `website-doc-examples` | Aligned | Needs work | Aligned | F1: default CLI reporting exposes Drizzle failures; request errors still fail the command. |
| `apps/website/examples/docs/orders/apps/api/src/main.ts` | `website-doc-examples` | Aligned | Needs work | Aligned | F1: default CLI reporting exposes Drizzle failures from order submission. |
| `apps/website/examples/docs/orders/apps/api/src/orders/Definitions.ts` | `website-doc-examples` | Aligned | N/A | Aligned | Builds typed producer bindings in an application Layer; F3 concerns worker installation. |
| `apps/website/examples/docs/orders/apps/api/src/orders/InvoiceDelivery.ts` | `website-doc-examples` | Needs work | Aligned | Aligned | F3: transaction-bound recipes target a job the shipped worker never claims. |
| `apps/website/examples/docs/orders/apps/api/src/orders/OrderSubmission.ts` | `website-doc-examples` | Aligned | N/A | Aligned | Boundary schema and typed conflict compare retained business fields and invoice intent; no observation boundary. |
| `apps/website/examples/docs/orders/apps/api/src/orders/Orders.ts` | `website-doc-examples` | Aligned | N/A | Aligned | Intentional before-state in the tutorial; the separate write and send illustrate the failure motivating durable enqueue. |
| `apps/website/examples/docs/orders/apps/api/src/orders/PlaceOrder.ts` | `website-doc-examples` | Aligned | Aligned | Aligned | Validates input and atomically creates the order and consequence; duplicate create is intentionally rejected. |
| `apps/website/examples/docs/orders/apps/api/src/orders/PlaceOrderIdempotent.ts` | `website-doc-examples` | Aligned | Aligned | Aligned | Compares retained intent, writes the receipt atomically, and reads receipts outside an uncertain transaction. |
| `apps/website/examples/docs/orders/apps/api/src/orders/PlaceOrderWithInvoice.ts` | `website-doc-examples` | Aligned | Aligned | Aligned | Checks replay intent, including invoice choice, and commits both slots with one receipt. |
| `apps/website/examples/docs/orders/apps/api/src/orders/SubmissionScenarios.ts` | `website-doc-examples` | Aligned | N/A | Aligned | Checks enqueue identities and typed failures outside the owner transaction; the delivery scenario asserts production only. |
| `apps/website/examples/docs/orders/apps/api/src/orders/TransactionalEmails.ts` | `website-doc-examples` | Aligned | N/A | Aligned | Typed application port for the tutorial’s before-state; no provider or telemetry implementation. |
| `apps/website/examples/docs/orders/apps/worker/src/main.ts` | `website-doc-examples` | Needs work | Pending | Aligned | F3: expanded catalog omits recipient-aware delivery; scoped polling is explicit, but CLI telemetry delivery was not exercised. |
| `apps/website/examples/docs/orders/apps/worker/src/orders/Definitions.ts` | `website-doc-examples` | Aligned | N/A | Aligned | Worker owns the typed invoice handoff producer; no execution or observation at setup. |
| `apps/website/examples/docs/orders/apps/worker/src/orders/SyntheticMail.ts` | `website-doc-examples` | Aligned | Aligned | Aligned | Writes a durable synthetic record under a stable key and conservatively preserves write uncertainty. |
| `apps/website/examples/docs/orders/apps/worker/src/orders/TransactionalEmails.ts` | `website-doc-examples` | Aligned | N/A | Aligned | Port distinguishes a known busy provider from uncertain acceptance; no telemetry implementation. |
| `apps/website/examples/docs/orders/apps/worker/src/orders/jobs/CreateInvoice.ts` | `website-doc-examples` | Aligned | Aligned | Needs work | F6: a known permanent body failure can be reported as an uncertain commit. |
| `apps/website/examples/docs/orders/apps/worker/src/orders/jobs/EmailCodes.ts` | `website-doc-examples` | Aligned | N/A | Aligned | Shared, bounded failure-code declaration; it emits no signal. |
| `apps/website/examples/docs/orders/apps/worker/src/orders/jobs/SendConfirmation.ts` | `website-doc-examples` | Aligned | Aligned | Aligned | Reuses the job ID and distinguishes retryable rejection from uncertain acceptance. |
| `apps/website/examples/docs/orders/apps/worker/src/orders/jobs/SendInvoice.ts` | `website-doc-examples` | Aligned | Aligned | Needs work | F6: every database read failure is classified as a retry, including permanent failures. |
| `apps/website/examples/docs/orders/packages/database/src/Database.ts` | `website-doc-examples` | Aligned | Aligned | Aligned | Shares the native client between Drizzle and jobs, and gates startup on jobs readiness. |
| `apps/website/examples/docs/orders/packages/database/src/Migrations.ts` | `website-doc-examples` | Aligned | N/A | N/A | Host-owned DDL defines receipts, invoices, and synthetic-mail constraints; no runtime migration or recovery. |
| `apps/website/examples/docs/orders/packages/database/src/schema.ts` | `website-doc-examples` | Aligned | N/A | N/A | Query declarations match the application-owned migration path; no runtime observation or recovery. |
| `apps/website/examples/docs/orders/packages/orders/src/contracts/identifier-patterns.ts` | `website-doc-examples` | Aligned | N/A | N/A | Pure shared identifier pattern; no runtime observation or error translation. |
| `apps/website/examples/docs/orders/packages/orders/src/contracts/invoice-delivery.ts` | `website-doc-examples` | Needs work | N/A | Aligned | F3: this distinct name/version has no handler in the shipped worker; the definition emits no telemetry. |
| `apps/website/examples/docs/orders/packages/orders/src/contracts/jobs.ts` | `website-doc-examples` | Aligned | N/A | Aligned | Shared, typed catalog for the base and expanded tutorials; observation is owned by execution. |
| `apps/website/hosting/Assets.ts` | `website` | Pending | N/A | Aligned | Final-HTML stylesheet and CSP generation traced; emitted assets and native header delivery unverified. Build failures propagate; no runtime telemetry. |
| `apps/website/src/components/docs/CodeExample.d.astro.ts` | `website` | Aligned | N/A | N/A | Declaration bridges the Astro factory; it has no runtime behavior. |
| `apps/website/src/components/docs/DeepDiveTraces.ts` | `website` | Aligned | N/A | Aligned | Synthetic trace data distinguishes retry, isolation and unknown outcomes; it emits no operational telemetry. |
| `apps/website/src/components/docs/ExtractExample.ts` | `website` | Aligned | N/A | Aligned | Build-time reads, real-path confinement and region validation; local probes passed. No runtime signal. |
| `apps/website/src/components/docs/ShellStyles.ts` | `website` | Aligned | N/A | N/A | Docs-shell presentation only; no runtime instrumentation or failure boundary. |
| `apps/website/src/components/docs/VisualGeometry.ts` | `website` | Needs work | N/A | N/A | SVG animation lifetime discards progress on pause (F1); no telemetry or modeled failure boundary. |
| `apps/website/src/components/docs/VisualState.ts` | `website` | Aligned | N/A | Aligned | Pure presentation preserves confirmed rollback and suppresses claims on rolled-back work. No live telemetry. |
| `apps/website/src/components/docs/VisualStyles.ts` | `website` | Aligned | N/A | N/A | Diagram presentation and reduced-motion styling only; no runtime instrumentation or failure boundary. |
| `apps/website/src/components/docs/WorkerDrainTrace.ts` | `website` | Aligned | N/A | N/A | Pure simulator; all 3,072 slider combinations checked. Rates are illustrative and inputs are bounded by the UI. |
| `apps/website/src/components/docs/index.ts` | `website` | Aligned | N/A | N/A | Intentional CodeExample export; no runtime policy of its own. |
| `apps/website/src/components/illustrations/Playback.ts` | `website` | Aligned | N/A | N/A | Browser adapter owns visibility and motion subscriptions and tears them down; no application telemetry or modeled failures. |
| `apps/website/src/components/illustrations/PlaybackHost.ts` | `website` | Aligned | N/A | N/A | Custom element bridges native connection events; React retains playback state. No telemetry or modeled failures. |
| `apps/website/src/components/landing/Content.ts` | `website` | Needs work | N/A | N/A | Live landing snippets match the example in the local comparison and reproduce its per-drain provisioning (F2). Display text only. |
| `apps/website/src/components/landing/LandingExample.ts` | `website` | Needs work | Aligned | Aligned | Per-drain provisioning recreates permits (F2). Host owns telemetry; matched job failures and rollback propagate. |
| `apps/website/src/components/landing/LandingStyles.ts` | `website` | Aligned | N/A | N/A | Styles for the retained storyboard island; no production route imports it. No telemetry or failure boundary. |
| `apps/website/src/components/landing/Playback.ts` | `website` | Aligned | N/A | N/A | Active landing island gates worker playback on commit and shares timing between the countdown and row motion. No telemetry or modeled failures. |
| `apps/website/src/components/landing/PlaybackClock.ts` | `website` | Aligned | N/A | N/A | Pure clock and source-line mapping; four clock tests passed. No telemetry or external failure boundary. |
| `apps/website/src/components/landing/Storyboard.ts` | `website` | Aligned | N/A | Aligned | Retained synthetic storyboard preserves retry delay and bounded worker slots; no live telemetry. |
| `apps/website/src/components/landing/shared/jobs/orders.ts` | `website` | Aligned | N/A | Aligned | Lazy shared definitions use public APIs and preserve typed setup failures; no execution or telemetry on import. |
| `apps/website/src/content.config.ts` | `website` | Aligned | N/A | Aligned | Build-time loader owns docs IDs and delegates validation to Starlight schemas; no runtime telemetry. |
| `apps/website/tests/docs-reference/Declarations.ts` | `website-doc-examples` | Pending | N/A | Aligned | Fresh declaration emit and export extraction were source-reviewed; compiler output was not regenerated. |
| `apps/website/tests/docs-reference/DrizzlePrototype.ts` | `website-doc-examples` | Pending | Aligned | Aligned | Separates installed, source, and synthetic evidence and records limits; the archive/install gate was not run. |
| `apps/website/tests/docs-reference/DrizzlePrototypePostgreSql.ts` | `website-doc-examples` | Pending | N/A | Pending | Source oracle covers PID/xid, rollback, and synthetic post-commit response loss; real PG was not exercised. |
| `apps/website/tests/docs-reference/DrizzlePrototypeRuntime.ts` | `website-doc-examples` | Aligned | N/A | Aligned | Recording-client fixture ran and passed; it is a query/order/error probe, not a telemetry or PG atomicity test. |
| `apps/website/tests/docs-reference/PostgreSqlRuntime.ts` | `website-doc-examples` | Pending | N/A | Pending | Source oracle covers ready, enqueue, drain, and report files; real PG and CLI child processes were not exercised. |
| `apps/website/tests/docs-reference/Qualify.ts` | `website-doc-examples` | Pending | Needs work | Needs work | F8: cleanup can prevent the evidence receipt from being written; full packed and disposable-PG qualification was not run. |
| `apps/website/tests/docs-reference/Reference.ts` | `website-doc-examples` | Pending | N/A | Aligned | Asserts export/signature parity and generated-byte equality; fresh generation and comparison were not run. |
| `apps/website/tests/docs-reference/Runtime.ts` | `website-doc-examples` | Pending | N/A | Pending | Source-reviewed codec, file, handler, and negative-control assertions; the file-writing runtime fixture was not run. |
| `apps/website/tests/docs-reference/Setup.test.ts` | `website-doc-examples` | Aligned | N/A | Aligned | Asserts one graph per Layer build and fresh independent setup; no telemetry contract. |
| `apps/website/tests/docs-reference/Snippets.ts` | `website-doc-examples` | Needs work | N/A | Needs work | F7: ignores region references used by the renderer; reproduced with an in-memory mutation. |
| `apps/website/tests/modernization/Browser.e2e.ts` | `website-site-tests` | Needs work | Aligned | Aligned | F1: paging fixture cannot distinguish an opaque cursor from a row ID; stale-read and no-replay assertions are explicit. |
| `apps/website/tests/modernization/BrowserObservations.ts` | `website-site-tests` | Aligned | N/A | N/A | Test-only types used by browser probes; no signal emission or failure handling. |
| `apps/website/tests/modernization/Dashboard.e2e.ts` | `website-site-tests` | Aligned | Pending | Aligned | Delegates to three retained browser checks and fails on child failure; browser evidence was not generated. |
| `apps/website/tests/modernization/DateTime.e2e.ts` | `website-site-tests` | Aligned | Pending | Aligned | Delegates to the canonical fixture build and browser check; Chromium and CSP evidence was not generated. |
| `apps/website/tests/modernization/Details.e2e.ts` | `website-site-tests` | Aligned | Aligned | Aligned | Synthetic drawer/full-page check collects page errors and asserts stale-generation and payload-relock behavior. |
| `apps/website/tests/modernization/Docs.unit.ts` | `website-site-tests` | Aligned | N/A | Aligned | Calls the canonical snippet checker and its malformed-region controls; no telemetry role. |
| `apps/website/tests/modernization/Extraction.unit.ts` | `website-site-tests` | Aligned | N/A | Aligned | Exercises extraction rejection and synthetic asset boundaries; no telemetry role. |
| `apps/website/tests/modernization/FixtureServer.ts` | `website-site-tests` | Aligned | N/A | Needs work | F2: the reusable loopback server does not handle rejected async listeners; no product telemetry role. |
| `apps/website/tests/modernization/Guide.ts` | `website-site-tests` | Aligned | N/A | Aligned | Uses canonical built assets and asserts the legacy alias exists; no telemetry role. |
| `apps/website/tests/modernization/Installed.e2e.ts` | `website-site-tests` | Aligned | Aligned | Needs work | F3: assumes an evidence parent exists; the receipt otherwise distinguishes the exact foreign strict failure from independent gates. |
| `apps/website/tests/modernization/Projects.ts` | `website-site-tests` | Aligned | N/A | Pending | Registrar is disjoint and preserves the HTTP StyleX hook; pinned provider shutdown was not exercised; no telemetry role. |
| `apps/website/tests/modernization/ProviderLifecycle.ts` | `website-site-tests` | Aligned | Aligned | Pending | Exact module selection, resource checks and separate test status are explicit; natural exit for all partitions was not exercised. |
| `apps/website/tests/modernization/RepairAdapters.e2e.ts` | `website-site-tests` | Aligned | Pending | Aligned | Delegates to focus, applicability and composition checks; browser receipt and no-replay evidence was not generated. |
| `apps/website/tests/modernization/RetainedAdapters.e2e.ts` | `website-site-tests` | Aligned | Pending | Aligned | Routes to compiled-browser checks and propagates child failures; no artifact or browser evidence was generated. |
| `apps/website/tests/modernization/RetainedComponents.e2e.ts` | `website-site-tests` | Aligned | Pending | Aligned | Delegates to the focus, payload and repair fixtures; lifecycle and negative-control evidence was not generated. |
| `apps/website/tests/modernization/Runner.ts` | `website-site-tests` | Aligned | Needs work | Needs work | F4: child timeouts and spawn failures lose their identifying diagnostics. |
| `apps/website/tests/modernization/SiteAdapters.e2e.ts` | `website-site-tests` | Aligned | N/A | Needs work | F2: supplies a real async listener to the fixture server; the bridge owns no product telemetry. |
| `apps/website/tests/modernization/StaticAssets.unit.ts` | `website-site-tests` | Aligned | N/A | Aligned | Uses isolated synthetic assets and asserts reserved-route, method and CSP behavior; no telemetry role. |
| `apps/website/tests/modernization/StatsChart.unit.ts` | `website-site-tests` | Aligned | N/A | N/A | Imports the actual render assertions; displayed job statistics are fixture data, and the wrapper has no failure policy. |
| `apps/website/tests/modernization/Theme.unit.ts` | `website-site-tests` | Pending | N/A | N/A | Contrast coverage omits Cancelled; a direct source-palette probe passed on all four surfaces; no telemetry or failure policy. |
| `apps/website/tests/modernization/WebSocketFixture.ts` | `website-site-tests` | Aligned | N/A | N/A | Resolves the locked test transport through Miniflare; callers own socket lifecycle and diagnostics. |
| `apps/website/tests/order-tutorial/Bindings.ts` | `deployment-examples` | Aligned | N/A | Aligned | Public bindings and physical rows exercise replay, policy, routing, and typed conflicts; no application telemetry boundary. |
| `apps/website/tests/order-tutorial/Content.ts` | `deployment-examples` | Aligned | N/A | Aligned | Checks rendered snippets against canonical source and validates built links; no application telemetry boundary. |
| `apps/website/tests/order-tutorial/Corrections.ts` | `deployment-examples` | Aligned | N/A | Needs work | Checks served bytes and browser behavior; the initial asset sweep has no explicit request or body deadline (F5). |
| `apps/website/tests/order-tutorial/PostgreSql.ts` | `deployment-examples` | Aligned | Aligned | Pending | The fixture asserts read-only receipt reconciliation after synthetic acknowledgement loss, but its CLI subprocess checks cover successful exits only. |
| `apps/website/tests/order-tutorial/Qualify.ts` | `deployment-examples` | Aligned | Needs work | Needs work | Exercises isolated installed consumers; a Docker teardown failure can suppress the qualification receipt and skip later cleanup (F6). |
| `apps/website/tests/origin/Admission.test.ts` | `website-site-tests` | Aligned | N/A | Aligned | Direct checks distinguish denial, sanitized 503 and interruption; no exported telemetry oracle. |
| `apps/website/tests/origin/Policy.test.ts` | `website-site-tests` | Aligned | N/A | Aligned | Exercises canonical origins and fail-closed configuration; the pure policy has no telemetry role. |
| `apps/website/tests/site-modernization/Illustrations.test.ts` | `website-site-tests` | Aligned | N/A | Aligned | Checks educational models, including rollback and persisted retry; simulated counts are not telemetry. |
| `apps/website/tests/site-modernization/Islands.browser.ts` | `website-site-tests` | Aligned | Aligned | Needs work | F5: acquires the listener before fallible setup enters the cleanup block. |
| `apps/website/tests/site/ApiDesign.ts` | `website-site-tests` | Pending | N/A | Aligned | Five displayed fences verified and four negative type controls inspected; pinned compiler and rendered artifact were unavailable; no telemetry role. |
| `apps/website/tests/site/Browser.ts` | `website-site-tests` | Aligned | Aligned | Needs work | F5: Chromium launch can fail before listener cleanup is registered. |
| `apps/website/tests/site/JobVisuals.ts` | `website-site-tests` | Needs work | Needs work | Aligned | F6: the check reports playback cleanup after counting nodes in an idle island. |
| `apps/website/tests/site/Routes.ts` | `website-site-tests` | Aligned | Needs work | Aligned | F7: exercises native local HTTP with private mode off, but labels its denials as hosted evidence. |
| `apps/website/tests/ui/AcknowledgementFocus.ts` | `website-ui-interaction-tests` | Aligned | Needs work | Needs work | Production bundle with gated HTTP; the expiry assertion can pass before the response is processed, and a diagnostic write can block cleanup. |
| `apps/website/tests/ui/Atoms.test.ts` | `website-ui-state-tests` | Aligned | N/A | Aligned | Exercises the real registry through the browser port; covers authority, uncertain commands, and exact receipts. Snapshot redaction is a UI assertion, not a telemetry assertion. |
| `apps/website/tests/ui/BackgroundReads.test.ts` | `website-ui-state-tests` | Aligned | N/A | Aligned | Exercises silent refresh, bounded page recovery, and stale-result fencing with controlled reads. No telemetry sink. |
| `apps/website/tests/ui/BodyCleanup.test.ts` | `website-ui-host-tests` | Aligned | N/A | Needs work | Exercises three real reader paths; no telemetry role; assertions can miss incorrect exits, cancellation order, or deadlines. |
| `apps/website/tests/ui/Browser.ts` | `website-ui-host-tests` | Aligned | Needs work | Aligned | Canonical fixture and guide inputs; receipt can identify the Git index as the tested tree. |
| `apps/website/tests/ui/BrowserEntry.ts` | `website-ui-host-tests` | Aligned | Aligned | Aligned | Production build excludes the fixture; counters and scripted failures support the paging, disposal, and no-replay callers. |
| `apps/website/tests/ui/DashboardRefresh.ts` | `website-ui-interaction-tests` | Aligned | Needs work | Aligned | The receipt claims WebSocket refresh coverage without tying a refresh to an invalidation. |
| `apps/website/tests/ui/DateTime.browser.ts` | `website-ui-interaction-tests` | Aligned | Aligned | Aligned | Canonical component fixture separates presentation from scheduling and checks invalid, absent, and zero timestamps. |
| `apps/website/tests/ui/DateTimeFormat.test.ts` | `website-ui-interaction-tests` | Aligned | N/A | Aligned | Pure formatter assertions; no telemetry boundary. |
| `apps/website/tests/ui/Declutter.browser.ts` | `website-ui-interaction-tests` | Needs work | Aligned | Aligned | The legacy URL check asserts removal of a different key from the one supplied. |
| `apps/website/tests/ui/DetailsIntegration.ts` | `website-ui-host-tests` | Needs work | Aligned | Aligned | Production Client and synthetic HTTP are clearly scoped; fixture accepts the detail request regardless of the requested identity. |
| `apps/website/tests/ui/OperatorReappearance.browser.ts` | `website-ui-interaction-tests` | Pending | Needs work | Aligned | Registered coverage reaches full details only; the zero-mutation counter also misses the real scenario POST route. |
| `apps/website/tests/ui/Operators.test.ts` | `website-ui-state-tests` | Aligned | N/A | Needs work | Exact redrive receipt and rejection assertions are useful; the reset-blocking assertion cannot establish its claimed guard (F1). No telemetry sink. |
| `apps/website/tests/ui/Packed.ts` | `website-ui-host-tests` | Pending | Aligned | Aligned | Fresh installed graph and browser build were unverified; the exact-six foreign declaration failure is deliberately preserved. |
| `apps/website/tests/ui/PreviewSession.ts` | `website-ui-host-tests` | Aligned | Needs work | Aligned | Loopback-only session probe; its completion check can credit an unrelated starter job. |
| `apps/website/tests/ui/Primitives.ts` | `website-ui-interaction-tests` | Needs work | Aligned | Aligned | The sparse-pagination negative assertion cannot see the production ellipsis label. |
| `apps/website/tests/ui/Production.ts` | `website-ui-host-tests` | Pending | Aligned | Aligned | CI caller and artifact hashes were inspected; rendered production assets and CSP behavior were unverified. |
| `apps/website/tests/ui/ReadMetadata.test.ts` | `website-ui-state-tests` | Needs work | N/A | Needs work | Real query builder and read service, but the assertions miss page and totals regressions and do not observe pre-query rejection (F2–F3). No telemetry sink. |
| `apps/website/tests/ui/Reads.test.ts` | `website-ui-state-tests` | Aligned | N/A | Aligned | Covers real query ownership, stale snapshots, and safe UI errors; the generation test exercises execution rows, not problem rows (C1). No telemetry sink. |
| `apps/website/tests/ui/ReadsFixtures.ts` | `website-ui-state-tests` | Aligned | N/A | Aligned | Controlled keyset fixture with typed detail misses; raw anchors and mutable data are appropriate for the browser-state tests. No telemetry sink. |
| `apps/website/tests/ui/RealPg.ts` | `website-ui-host-tests` | Pending | Needs work | Needs work | Owned native caller traced; PG/workerd behavior unverified; demo bootstrap escapes observation and teardown can short-circuit. |
| `apps/website/tests/ui/Reconciliation.ts` | `website-ui-state-tests` | Needs work | Aligned | Needs work | Captures browser errors and identifies the successful run; a focus assertion can run before reconciliation finishes, and a close failure can skip server cleanup (F4–F5, C2). |
| `apps/website/tests/ui/RepairAtoms.test.ts` | `website-ui-state-tests` | Needs work | N/A | Aligned | Exercises real pending-request and receipt routing with controlled ports, but committed fixtures cannot come from the real service (F6). No telemetry sink. |
| `apps/website/tests/ui/RetryTime.test.ts` | `website-ui-state-tests` | Needs work | N/A | N/A | Tests an unwired helper; the exact-time assertion is locale-sensitive and does not prove a timezone is displayed (F7, C3). Pure formatting, with no telemetry or modeled failure boundary. |
| `apps/website/tests/ui/Runtime.test.ts` | `website-ui-state-tests` | Needs work | N/A | Aligned | Exercises scoped runtime and socket callbacks, but the fake clock does not drive the polling or countdown timers (F8). Connection state is a UI assertion, not telemetry. |
| `apps/website/tests/ui/ShellPayload.ts` | `website-ui-host-tests` | Needs work | Aligned | Aligned | Clearly scoped synthetic HTTP/WS receipt; the fixture serves a payload catalog inconsistent with the selected job. |
| `apps/website/tests/ui/StatsChart.browser.ts` | `website-ui-interaction-tests` | Aligned | Needs work | N/A | The output implies motion behavior was checked; the motion loop checks tab order only. No failure handling is exercised. |
| `apps/website/tests/ui/StatsFixture.ts` | `website-ui-state-tests` | Aligned | N/A | N/A | Mounts the real dashboard with synthetic stats for the chart runner. The fixture owns neither telemetry nor a modeled failure boundary. |
| `apps/website/tests/ui/Ux.ts` | `website-ui-interaction-tests` | Aligned | Needs work | Needs work | The generation-change scenario can pass without an old response arriving after revocation. |
| `apps/website/tests/ui/details/Focus.browser.ts` | `website-ui-interaction-tests` | Aligned | Needs work | Needs work | Fixture disposal failures are discarded before cleanup is reported. |
| `apps/website/tests/ui/details/Navigation.test.ts` | `website-ui-interaction-tests` | Needs work | N/A | Aligned | The Back-path regression checks the wrong legacy key. The in-memory navigation test owns no telemetry. |
| `apps/website/tests/ui/payload/Browser.ts` | `website-ui-host-tests` | Aligned | Needs work | Aligned | Isolated real component and crypto; the receipt claims broader plaintext and key checks than it performs. |
| `apps/website/tests/ui/payload/Jobs.compile.ts` | `website-ui-host-tests` | Needs work | N/A | N/A | The temporary DTO still shadows the registered contract; this type-only fixture emits no telemetry and handles no failures. |
| `apps/website/tests/ui/payload/Qualify.ts` | `website-ui-host-tests` | Aligned | Needs work | Aligned | Required command failures affect exit status; receipt provenance and several gate descriptions are stale. |
| `apps/website/tests/ui/repair/Applicability.browser.ts` | `website-ui-repair-tests` | Aligned | Aligned | Needs work | Production UI over synthetic HTTP; busy-state checks can race the request gate. |
| `apps/website/tests/ui/repair/Applicability.real.ts` | `website-ui-repair-tests` | Aligned | Needs work | Needs work | Uses the real command and worker paths; state, retry, and cleanup evidence can be misleading. |
| `apps/website/tests/ui/repair/Applicability.test.ts` | `website-ui-repair-tests` | Aligned | N/A | Aligned | Composes the real projection and UI predicates; no telemetry boundary. |
| `apps/website/tests/ui/repair/Browser.ts` | `website-ui-repair-tests` | Aligned | Aligned | Pending | Isolated component fixture with build hashes and browser error capture; interactive failure and focus assertions were not run. |
| `apps/website/tests/ui/repair/Composition.ts` | `website-ui-repair-tests` | Needs work | Aligned | Needs work | Uses the production client, but the mock does not enforce the exact repair and resolution receipt routes. |
| `apps/website/tests/ui/repair/Fixture.ts` | `website-ui-repair-tests` | Aligned | N/A | N/A | Schema-decoded synthetic inputs; no telemetry or recoverable failure boundary. |
| `apps/website/tests/ui/repair/Http.test.ts` | `website-ui-repair-tests` | Aligned | N/A | Needs work | Tests the real handler with controlled services; status assertions omit the public response bodies. Live hints are application behavior, not telemetry. |
| `apps/website/tests/ui/repair/Projection.test.ts` | `website-ui-repair-tests` | Needs work | N/A | Aligned | Real codec and projection cover bounded artifact failures; the creation-time test never exercises the detail mapper. No telemetry boundary. |
| `apps/website/tests/ui/repair/Read.test.ts` | `website-ui-repair-tests` | Aligned | N/A | Needs work | Tests the real read service with a fake database; its generation case does not exercise cursor generation binding. No telemetry boundary. |

### examples/

| File | Slice | Architecture | Observability | Error handling | Notes |
| --- | --- | --- | --- | --- | --- |
| `examples/cloudflare-alchemy/alchemy.run.ts` | `deployment-examples` | Aligned | N/A | N/A | Stack composes the Worker Layer; the Worker owns runtime telemetry and HTTP mapping. |
| `examples/cloudflare-alchemy/src/Application.ts` | `deployment-examples` | Aligned | Needs work | Needs work | Scoped HTTP entrypoint; commit uncertainty, wake degradation, and response completion are not distinguishable at the edge (F1, F3). |
| `examples/cloudflare-alchemy/src/Coordinator.ts` | `deployment-examples` | Aligned | Needs work | Aligned | Fresh callback scope and deadline preserve the repair path; callback failures and timeouts lack an app-owned diagnostic (F3). |
| `examples/cloudflare-alchemy/src/Database.ts` | `deployment-examples` | Aligned | Aligned | Aligned | Lazy binding accessor and bounded origin-parse error avoid retaining or printing credentials. |
| `examples/cloudflare-alchemy/src/Domain.ts` | `deployment-examples` | Aligned | N/A | Aligned | Handler adapter maps denial to `Dead` and unconfirmed delivery to `OutcomeUnknown`; library telemetry owns attempt outcomes. |
| `examples/cloudflare-alchemy/src/Invocation.ts` | `deployment-examples` | Aligned | Aligned | Needs work | Same-client transaction and library attempt telemetry; provider redirects can falsely confirm delivery (F2). |
| `examples/cloudflare-alchemy/src/PostgresClient.ts` | `deployment-examples` | Aligned | N/A | Aligned | Invocation owns a scoped pool with configured SQL limits; this helper owns no telemetry boundary. |
| `examples/cloudflare-alchemy/src/SharedConfig.ts` | `deployment-examples` | Aligned | N/A | Aligned | Keeps the invocation binding lazy and config failures in the Effect channel; no telemetry boundary. |
| `examples/cloudflare-alchemy/src/Wake.ts` | `deployment-examples` | Aligned | N/A | Aligned | Serialized wake updates preserve earlier deadlines and durable repair; the coordinator owns callback reporting. |
| `examples/cloudflare-alchemy/tests/Cleanup.ts` | `deployment-examples` | Aligned | Needs work | Needs work | Checks exit shape but reports pool cleanup on all four channels without observing each release (F4). |
| `examples/cloudflare-alchemy/tests/Flow.ts` | `deployment-examples` | Aligned | Aligned | Aligned | Separate flow mapping and append-only call evidence let the real runner detect repeated work after lost wake or restart. |
| `examples/cloudflare-alchemy/tests/Policy.ts` | `deployment-examples` | Aligned | N/A | Pending | Covers delay policy, admission, and the stable provider key; the handler fixture only succeeds, so it leaves uncertain-delivery classification unverified. |

### packages/

| File | Slice | Architecture | Observability | Error handling | Notes |
| --- | --- | --- | --- | --- | --- |
| `packages/playground-contracts/qualification/Run.ts` | `playground-contracts` | Needs work | Pending | Needs work | Q1: Archive comparison is one-way; end-to-end CLI logs and receipt were not verified. |
| `packages/playground-contracts/src/Changes.ts` | `playground-contracts` | Aligned | N/A | Aligned | Bounded, scoped invalidation hints; the schema emits no telemetry. |
| `packages/playground-contracts/src/Cookies.ts` | `playground-contracts` | Aligned | N/A | Aligned | Name selection is separate from origin authorization; callers supply parsed origins and this helper emits no telemetry. |
| `packages/playground-contracts/src/Definitions.ts` | `playground-contracts` | Aligned | N/A | Aligned | Shared, typed definition and producer setup; the queue uses a fixed valid name and setup owns no runtime telemetry. |
| `packages/playground-contracts/src/Fixtures.ts` | `playground-contracts` | Aligned | N/A | Aligned | Strictly decoded authored fixtures; the observation is explicitly mock data. |
| `packages/playground-contracts/src/Jobs.ts` | `playground-contracts` | Aligned | N/A | Aligned | Bounded DTOs distinguish list metadata, detail payloads, and retained facts; observation fields carry data, not telemetry. |
| `packages/playground-contracts/src/LiveProtocol.ts` | `playground-contracts` | Aligned | N/A | Aligned | Bounded signal and acknowledgement shapes; socket lifetime and instrumentation belong to adapters. |
| `packages/playground-contracts/src/MockLayer.ts` | `playground-contracts` | Aligned | Aligned | Needs work | M1: New read methods and problem-only filters do not honor the real read contract. |
| `packages/playground-contracts/src/Operators.ts` | `playground-contracts` | Aligned | N/A | Aligned | Guards, command identity, receipt correlation, and unknown outcomes are explicit; no telemetry is emitted here. |
| `packages/playground-contracts/src/Repairs.ts` | `playground-contracts` | Aligned | N/A | Needs work | R1: The reason decoder accepts strings the admission digest rejects; audit data is not a telemetry signal. |
| `packages/playground-contracts/src/Routes.ts` | `playground-contracts` | Aligned | N/A | N/A | Inert route constants; no operation or failure channel. |
| `packages/playground-contracts/src/Sandbox.ts` | `playground-contracts` | Aligned | N/A | Aligned | Bounded scope and generation; authenticated access is kept out of the wire schemas, which emit no telemetry. |
| `packages/playground-contracts/src/ScenarioCatalogs.ts` | `playground-contracts` | Aligned | N/A | N/A | Portable catalog identities; no execution, instrumentation, or failure path. |
| `packages/playground-contracts/src/ScenarioPayloads.ts` | `playground-contracts` | Aligned | N/A | Aligned | Readable editor and encoded wire shapes stay separate from the worker codec; no telemetry is emitted. |
| `packages/playground-contracts/src/Scenarios.ts` | `playground-contracts` | Aligned | N/A | Aligned | Commit acknowledgement, uncertainty, and exact reset generation advance are distinct; no telemetry is emitted. |
| `packages/playground-contracts/src/Services.ts` | `playground-contracts` | Aligned | N/A | Aligned | Service ports separate authority, reads, and commands; public errors project only a bounded code. |
| `packages/playground-contracts/src/SyntheticCryptoFixture.ts` | `playground-contracts` | Aligned | N/A | Aligned | Web Crypto failures use bounded tags, owned buffers are scoped for cleanup, and the helper emits no telemetry. |
| `packages/playground-contracts/src/SyntheticDocument.ts` | `playground-contracts` | Aligned | N/A | Aligned | Pure document and envelope schemas bound fields without acquiring keys or emitting telemetry. |
| `packages/playground-contracts/tests/Contracts.test.ts` | `playground-contracts` | Aligned | N/A | Aligned | Source assertions cover strict DTOs, typed mock refusals, reset, and uncertainty; no telemetry assertions. |
| `packages/playground-contracts/tests/Operators.test.ts` | `playground-contracts` | Aligned | N/A | Aligned | Source assertions exercise strict command decoding and identity changes; no telemetry assertions. |
| `packages/playground-contracts/tests/Repairs.test.ts` | `playground-contracts` | Aligned | N/A | Aligned | Source assertions exercise canonical JSON limits and strict repair guards; no telemetry assertions. |
| `packages/playground-contracts/tests/SyntheticCryptoFixture.test.ts` | `playground-contracts` | Aligned | N/A | Needs work | T1: The excess-field case can pass without proving strict document decoding; no telemetry assertions. |
