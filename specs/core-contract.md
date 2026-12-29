# Shared core contracts

See the [README](../README.md) for complete compositions, the
[retry policy](retry-policy.md) for the persisted protocol and
[architecture decisions](architecture-decisions.md) for the design constraints.

## Modules and import directions

This shared-contract subset has the following public subpaths (ESM and declarations).
The complete current export inventory is in `package.json` and qualified by
`tests/docs/api/Qualify.ts`; this is not a six-subpath package inventory:

```text
effect-jobs/JobId
effect-jobs/JobIdentity
effect-jobs/JobPolicy
effect-jobs/JobFailure
effect-jobs/JobContract
effect-jobs/JobTransaction
```

The root remains empty, not an all-modules barrel. No subpath imports auth,
PostgreSQL, Drizzle, environment configuration, pools, workers or registry Layers.
No import starts work. The persistence must not enter core through a default Layer.

```text
Effect <- JobId / JobIdentity / JobPolicy
JobPolicy <- JobFailure
JobId + JobIdentity + JobPolicy <- JobContract
JobContract <- JobTransaction (public opaque capability and errors)
JobContract + JobTransaction <- internal/JobTransaction (lifetime mechanics)
JobContract + JobIdentity + JobPolicy + internal/JobTransaction <- later Job/JobProducer
JobContract <- later JobPayload/JobPayloadCodec
JobContract + JobFailure + JobPolicy <- later JobStore/internal/JobLifecycle
shared contracts + qualified active application handle <- later persistence bridges
```

`JobTransaction` has only a **type-only** reference to the internal symbol; the
internal leaf imports its public errors at runtime. There is no runtime cycle.
Only the later definition implementation and qualified persistence bridges consume
the internal leaf. `internal/*` is not a package export or custom-adapter API.
The transaction declaration references the internal symbol declaration; that file
must remain in the build artifact even though package export resolution denies
runtime deep imports. Do not duplicate symbols, brands or errors in later units.

## Identity and declaration validation

`JobId.JobId` is a nonempty string Schema branded `effect-jobs/JobId`; the Schema
and its inferred type share the name. IDs are library-assigned; their generation
and uniqueness are persistence obligations. No UUID algorithm or caller ID override
is selected here. Schema decoding brands persisted IDs; it is not production.

`JobIdentity` exports Schemas `QueueName`, `JobName`, `JobVersion`, `OperationName`,
`SlotName`, `OperationId`, `JobAddress` and `ProducerIdentity`. The last two
also have literal-preserving structural interfaces:

```ts
interface JobAddress<
  Q extends string = string,
  K extends string = string,
  V extends number = number
> {
  readonly queue: Q
  readonly name: K
  readonly version: V
}
interface ProducerIdentity<O extends string = string, S extends string = string> {
  readonly operation: O
  readonly operationId: string
  readonly slot: S
}
```

Queue names are 1–64 characters; name/operation/slot names 1–128, all ASCII
`^[a-z][a-z0-9.-]*$`. Version is integer 1–32,767. These preserve source bounds.
Operation IDs are valid scalar strings without NUL, 1–256 UTF-8 bytes, with exact
equality: no trimming, normalization or case folding. Application-branded strings
are accepted. Durable collation/equality must preserve this behavior.

`validateOperationId(value: string): Effect<void, InvalidOperationId>` validates lazily at execution and fails with only
`rule: "unicode-scalars" | "no-nul" | "utf8-length"` and length-rule
`byteLength`. It never includes the supplied ID. Untrusted non-string values use
Schema validation at the consumer boundary; do not export raw Schema diagnostics
containing sensitive inputs as enqueue errors.

`validateProducerDeclaration({ operation: string, slots: ReadonlyArray<string> }):
void` validates names and uniqueness synchronously; an empty slot list is valid
during assembly. It throws
`JobDeclarationError` containing `field` (`operation`, `slots`, or `slots[index]`),
the invalid declaration `value` where applicable, and actionable `expected` text.
`JobProducer.make(operation)` returns a lazy typed Effect validating the operation
and producing an empty immutable declaration. Add each consequence with
`producerEffect.pipe(JobProducer.withSlot(slot, job, { queue, policy? }))`. Each addition
returns a new producer without mutating the original. Slot names and bindings are
validated when the setup Effect executes, including the supported-Schema check.
Known duplicate slot names are rejected statically; every duplicate is rejected
at runtime with `JobDeclarationError`, never silently overwritten. No `build`,
`replaceSlot`, mutable builder or old record-constructor overload is exposed.
An empty producer has no statically legal enqueue slot, and runtime invalid slots
still fail through `InvalidJobInput` after transaction authority is checked.
Each addition copies and freezes its binding without freezing caller-owned
configuration; previously installed bindings are reused unchanged. Omitted policy
resolves to the library default. Operation and slot literals and
each Schema's payload/encoding services remain inferred. Production accepts
`{ slot, operationId, payload, availableAt?, policy? }` on ambient, standalone and
explicit-handle paths. Fixed `{ queue }` bindings prohibit any enqueue `queue`
property (even `undefined`); selectable `{ queues: [first, ...rest] }` bindings
require a member queue-name string, including singleton lists. The nonempty list
is closed, has unique names and no default. Missing/both routing declarations and
`defaultQueue` are invalid. Per-slot discriminated inputs preserve payload/routing
correlation without widening a slot to accept another slot's data.
Policy is an independently optional complete resolved replacement. Invalid routing
fails through `InvalidJobInput` (`catalog`), invalid policy through `policy`, before
encoding/insertion after transaction authority checks. Lists and members are copied
and frozen when setup executes without freezing caller configuration. Selected names and
nested policy are captured before asynchronous encoding.
Matching duplicates retain the original ID, queue, policy, availability and artifact.
Runtime ID validation uses the Effect error channel with bounded
`InvalidOperationId` diagnostics. No global registry, identity builder or mutable
builder is needed.

## Complete immutable policy

Use `import * as JobPolicy from "effect-jobs/JobPolicy"` and
`JobPolicy.make(options?: JobPolicyOptions): Effect<JobPolicy.JobPolicy, JobPolicy.JobPolicyConfigurationError>`.
Every public input field is optional:

| Field              | Input                                | Default                     |
| ------------------ | ------------------------------------ | --------------------------- |
| leaseDuration      | Effect Duration                      | 90 seconds                  |
| attemptTimeout     | Effect Duration                      | 30 seconds                  |
| retry              | JobRetryPolicy description           | fixed 5 seconds, 3 attempts |
| maxStalledCount    | integer                              | 1                           |
| completedRetention | Effect Duration or Duration.infinity | 90 days                     |
| deadRetention      | Effect Duration or Duration.infinity | infinity                    |

No raw millisecond input or hand-written `_tag` is required publicly. `make`
validates when its Effect is evaluated and fails through `JobPolicyConfigurationError`
with the exact `field` and `expected` constraint; expected configuration failures
are not synchronous throws or defects. Counters retain source limits:
maxFinalizedAttempts 1–100, maxStalledCount 0–100. Finite durations must resolve to integer
milliseconds 1–253,402,300,799,999; no rounding, truncation or clamping. Zero,
negative, fractional-millisecond and negative-infinity retention are rejected.
Only positive infinity is Forever, and only for retention.

`Retry.fixed`/`Retry.exponential` describe delays and `Retry.maxFinalizedAttempts` sets the
attempt limit. There is no `retryDelay` or top-level attempt-limit configuration
option and no deprecated compatibility path. Unknown option names are rejected.

`attemptTimeoutMillis < leaseDurationMillis` is mandatory. Response budget is
persistence configuration, not a policy field; later persistence qualification must
ensure the stored lease can support timeout plus its budget.

The resolved policy and every nested configuration object are frozen:

```ts
interface JobPolicy {
  readonly leaseDurationMillis: number
  readonly attemptTimeoutMillis: number
  readonly maxFinalizedAttempts: number
  readonly maxStalledCount: number
  readonly retrySchedule:
    | { readonly _tag: "FixedDelayV1"; readonly delayMillis: number }
    | {
        readonly _tag: "BackoffV1"
        readonly delayMillis: number
        readonly factor: number
        readonly maxDelayMillis: number
        readonly jitter: "None" | "Full" | "ProportionalV1"
      }
  readonly completedRetention: JobRetention
  readonly deadRetention: JobRetention
}
type JobRetention =
  { readonly _tag: "Forever" } | { readonly _tag: "Duration"; readonly millis: number }
```

`JobPolicy` validates the resolved in-memory model. `PersistedJobPolicy` is the
bidirectional storage codec: retained JSON uses `maxAttempts`, while decoded
policy exposes `maxFinalizedAttempts`. Encode through that codec before storing
JSON; serializing resolved policy directly is not the storage format. Persisted
decode requires the **complete** stored configuration and the cross-field
constraint; it never fills current defaults into old rows. `FixedDelayV1`,
`JobRetention`, `PositiveMillis` and `EpochMillis` remain runtime Schemas. Updated
deployment defaults cannot rewrite retained rows, and physical `attempts_made`
continues to map to the public `finalizedAttempts` counter without a migration.

`EpochMillis` preserves the source positive integer bound 1–253,402,300,799,999
for `availableAt`, `retryNotBefore` and `retryBefore`; accepting epoch zero would be a policy change, not
silently inferred from the superseded proposal. Ordinary past positive timestamps
are valid. The persistence must validate computed timestamp additions against the
same bound rather than overflowing/clamping. No database-time arithmetic is
implemented in this unit.

## Handler and enqueue contracts

`JobContract.HandlerInput<Payload>` is `{ readonly payload: Payload; readonly
context: HandlerContext }`. Context contains exactly jobId, catalog, producer and
nextFinalizationNumber, all readonly. No client, lease token, transaction, finalizer or
ambient handler dependency service is exposed.

nextFinalizationNumber is `finalizedAttempts + 1`. Claim/release do not increment finalized attempts;
confirmed fenced Complete/Retry/Dead/Isolate increments exactly once. Unknown
leaves attempts unchanged; stalled recovery has its own counter. Consequently
attempt numbers may repeat and are not external idempotency keys or invocation
counts. Enforcing those transitions belongs to the lifecycle unit.

`JobFailure` is a Schema/type union. `JobFailures` supplies checked frozen factories:

```ts
JobFailures.Retry({ code: FailureCode, retryNotBefore?: DateTime.Utc, retryBefore?: DateTime.Utc })
JobFailures.Dead({ code: FailureCode })
JobFailures.Isolate({ code: FailureCode })
JobFailures.OutcomeUnknown()
```

Codes are 1–128 characters matching `^[a-z0-9][a-z0-9_-]*$`. Both retry bounds use
`DateTime.Utc` within the `EpochMillis` range. The worker converts them to
epoch milliseconds before finalization. Catalog definition validates once and
throws an entry-specific `InvalidFailureCode`.
Dynamic strings use `FailureCode.parse` returning Result; an invalid retry instant throws
`InvalidJobFailure` naming its field, without recording input text. Domain errors are mapped by ordinary
Effect composition. Unknown is not a seventh lifecycle state; mixed causes,
defects, interruption or timeout never imply known-safe Retry. Runtime boundaries
must validate even structurally constructed failure values with `JobFailure`.

`EnqueueInput<Payload>` has required producer, decoded payload, resolved policy
and optional `availableAt: DateTime.Utc`. Preparation converts explicit eligibility
to epoch milliseconds. No job ID is supplied. `EnqueueResult` is a
`Data.taggedEnum` factory for `Inserted { jobId } | AlreadyPresent { jobId }`.
Results remain provisional until application commit.

The public producer API selects this metadata from its declared slot. Its
`enqueue` and `enqueueStandalone` resolve `JobEnqueue`; `enqueueInTransaction`
accepts a qualified callback capability. The standard artifact codec is fixed.
All forms preserve the selected Schema's encoding service requirements.

For matching producer tuples, duplicate equality compares job name/version and validated
canonical semantic payload/fingerprints only. It excludes queue routing, generated IDs, policy,
initial/current availability, ciphertext randomness and lifecycle state. Matching
duplicates return the original ID and retain first queue/policy/availability. Omitted
availability uses Effect Clock only on first insertion. Conflicts are typed
`JobIntegrityConflict` with no raw payload/identifiers; they cannot be swallowed
to commit partial application writes.

The configured storage admits only new policies that reserve attempt timeout plus
its single operation-response budget and keep lease expiry within the bounded
Effect Clock. `JobPolicyIncompatible` rejects a new record without inserting the
parent or payload. Matching duplicates still retain their original policy even
if current producer defaults are incompatible. A valid retained job incompatible
with the current claim budget fails with this configuration error without being
isolated or mutated; workers back off rather than classify it as corrupt payload.

`InvalidJobInput { field }` and `JobPayloadCodecError { reason }` are bounded
operation-owned errors. `JobTransaction.JobEnqueueError` unites those with
JobIntegrityConflict and JobsTransactionClosed. Provider errors stay in the
persistence's explicit E channel, not raw public diagnostic strings.

## Codec and prepared-payload seam

`EncodedJobPayload` contains `formatVersion: 1`, `payloadBytes: Uint8Array` and
`semanticProjectionBytes: Uint8Array`. `PreparedJob` contains catalog, producer,
complete policy, optional availableAt and encoded. It has no generated candidate
ID. Readonly byte properties **do not make Uint8Array immutable**: the codec owns
its output buffers, and a receiver must copy before retaining them. Internal
forwarding deliberately does not implement serialization or pretend to validate
fake byte fixtures.

Shared constants: payload and projection each 65,536 bytes; maximum depth 32;
maximum protected subtrees 16; maximum UTF-8 JSON Pointer visited by the codec
1,024 bytes; formatVersion 1. Statically overlong paths fail in `Job.make`.
The codec also checks actual paths, including array indices. Upgrade all workers
that consume affected jobs before producing paths longer than 256 bytes.
The codec implements exported function-type contracts:

```ts
type JobPayloadEncoder = <S extends Schema.Top>(
  schema: S,
  payload: S["Type"]
) => Effect.Effect<EncodedJobPayload, JobPayloadCodecError, S["EncodingServices"]>
type JobPayloadDecoder = <S extends Schema.Top>(
  schema: S,
  encoded: EncodedJobPayload
) => Effect.Effect<S["Type"], JobPayloadCodecError, S["DecodingServices"]>
```

The later codec exposes matching encode/decode functions; definitions must carry
encoding services into enqueue and capture decoding/handler services through
ordinary Layers. No `EncodingServices: never` limitation or hidden provisioning.

Protected markers describe application-owned envelope/fingerprint Schemas.
Require an **own** fingerprint with validated canonical JSON representation;
semantic projection excludes the remainder of that subtree. Marking proves no
encryption/authenticity. No projection callbacks, mandated crypto envelope, keys,
automatic encryption or generic AAD are introduced here. Full marker/codec runtime
and own-field checks belong to UPVE-857, not a parallel stub in contracts.

Codec qualification must cover finite fractional JSON numbers, nonfinite rejects,
locale-independent object order, meaningful array order, supported structs/arrays/
optionals/unions and explicit unsupported transformed/recursive mapping. Decode
validates format, bounds, UTF-8, schema and projection consistency before dispatch.
Canonical projection comparison is not an authenticity proof.

## Scoped explicit transaction seam

`JobsTransaction<E = never, R = never>` is an opaque callback capability. It has
no public constructor, arbitrary insert callback, query client, transaction
runner, savepoint, commit, rollback or replay. Its symbol is internal only.

The internal `withJoinedTransaction(insertOrCompare, body)` is a lifetime helper
for **qualified persistence callbacks**, not a generic public extension point:

```ts
withJoinedTransaction<A, E, R, StorageError, StorageRequirements>(
  insertOrCompare: (prepared: PreparedJob) =>
    Effect.Effect<EnqueueResult, StorageError | JobIntegrityConflict, StorageRequirements>,
  body: (tx: JobsTransaction<StorageError, StorageRequirements>) => Effect.Effect<A, E, R>
): Effect.Effect<A, E, R>

insertPrepared<E, R>(tx: JobsTransaction<E, R>, prepared: PreparedJob):
  Effect.Effect<EnqueueResult, E | JobIntegrityConflict | JobsTransactionClosed, R>
```

It allocates a fresh frozen capability per Effect execution, scopes the callback
and invalidates it at callback exit on success, typed failure, defect, synchronous
throw or interruption. Deferred/escaped enqueue Effects check liveness when run,
before invoking storage. Closed failure carries reason `callback-exited` and
an actionable message directing enqueue into the joinTransaction callback.
Callback-scoped fibers are scoped normally; unscoped escaping fibers and concurrent
transaction operations are not supported. Branding/lifetime checks are atomicity
correctness, not a sandbox against trusted application code or casts.

The persistence must bind the supplied exact active connection/source. The helper
cannot prove connection provenance, insert correctness, rollback or durable
atomicity, and these tests do not claim that it can. Custom adapters need a later
explicit qualified persistence extension contract, not a public re-export of this
helper. No Effect SQL/Drizzle/pg compatibility claim exists yet.

`JobTransactionsService<ManagerError, ManagerRequirements = never>` is the explicit
configured manager integration contract, not an implementation or Context tag:

```ts
withTransaction<A, E, R>(
  body: (tx: JobsTransaction<ManagerError>) => Effect.Effect<A, E, R>
): Effect.Effect<A, E | ManagerError, R | ManagerRequirements>
```

A qualified integration delegates join-or-establish to the application's manager;
it must not instantiate a second engine/pool. Explicit persistence join must never
open a new connection/transaction/savepoint, or independently commit/replay.
Application owner retains whole-operation commit knowledge and replay authority.

## Responsibilities and names

| Module          | Responsibility                                                      |
| --------------- | ------------------------------------------------------------------- |
| `Job`           | Immutable, namespaced name/version and payload Schema contract.     |
| `JobGroup`      | Pure named collection of job definitions.                           |
| `JobApi`        | Pure immutable aggregate of named groups.                           |
| `JobProducer`   | Immutable operation/slot bindings to job and default queue/policy.  |
| `JobWorker`     | Worker construction, queue concurrency and bounded `drain`.         |
| `JobPolling`    | Explicit scoped polling; independent of storage and migrations.     |
| `JobStorage`    | Portable configured execution store and its single response budget. |
| `JobSchedule`   | Read-only, bounded next-wakeup observations.                        |

Names are selected for the target API rather than retained for compatibility.
Persistence-specific entrypoints continue to be separate from portable contracts.
`JobRegistry`, `JobConsumer`, `JobPlan` and `JobWorkerRuntime` are not required
public concepts in the target. Internal helpers may remain when they have a real
responsibility; removal of public ceremony does not require rewriting the engine.

## Definitions, routing and identity

A job contract consists of namespaced name, version and payload Schema. Queue is
execution routing, not contract identity. Group keys are local implementation
aliases, not persisted job identities. Different versions can coexist in a group.

A producer declares its operation and consequence slots once. Each slot binds a
contract and resolved default policy to either a fixed `{ queue: JobQueue }` route
or an explicit closed `{ queues: [JobQueue, ...JobQueue[]] }` choice. Fixed enqueue
forbids a `queue` property, including `undefined`; selectable enqueue requires a
member queue-name string, even with one choice. There is no implicit/default choice.
Missing/both routing declarations, empty/invalid/duplicate lists and `defaultQueue`
fail through the typed error channel when setup executes. All three methods preserve per-slot payload/queue/
encoding-service correlation and accept independently optional complete `policy`
replacements. Configuration is copied without freezing caller objects; choice and
policy are captured before asynchronous encoding. Invalid routing reports typed
`InvalidJobInput.field = "catalog"` after authority/lifetime checks and before
encoding/insertion; invalid policy reports `"policy"`.
Dynamic IDs are rejected through the typed
enqueue error channel, not synchronous exceptions from a runtime-value builder.
Job and producer declarations validate lazily through their typed setup Effect.
Pure group/catalog declaration combinators remain synchronous.
`Job.make({ name, version?, payload })` returns a lazy Effect with
`InvalidJobDefinition`; the value contains only those contract fields.
`JobProducer.make(operation)` returns a lazy Effect starting with no slots; successive
`Producer.withSlot(name, job, { queue, policy? })` stages in `.pipe(...)` return
new producer Effects, retaining operation literals, per-slot payload and encoding
service inference. Each stage validates/snapshots its new binding and preserves
earlier bindings. Known duplicate names fail statically and every duplicate fails
through the typed setup channel at runtime, never replacing a slot. Empty declarations have no
legal typed enqueue slot. There is no `build`, replacement combinator or former
record-constructor overload. No constructor starts persistence work or codec services.

Deduplication remains scoped to one configured storage and keyed by
`(operation, operationId, slot)`. Duplicate semantic comparison includes name,
version and canonical payload/fingerprints. A matching duplicate retains the first
job ID, queue, policy and availability. A deployment routing change neither moves
an existing job nor creates another consequence. A changed semantic contract or
payload is still an integrity conflict. Moving production between databases or DO
instances does not preserve deduplication evidence automatically.

There is no mandatory tenant identity, per-tenant queue or DO topology. Shared
queues by work class are a supported application starting point; tenant authority,
globally unambiguous operation IDs, physical placement, fairness, DO alarm ownership
and any later tenant/shard routing remain application-owned. A logical queue name
does not create infrastructure or provide a storage/security/region boundary.

All actual migrations remain application-owned. Breaking source API changes do
not authorize reinterpretation or destruction of retained artifacts.

## Group handler contract

`JobGroup.make(name, { alias: definition, ... })` produces an immutable declaration through an Effect.
The name distinguishes group service requirements statically; it is not a durable
job identity. Separately constructed groups have distinct runtime Context keys.
Yielding `JobApi.make(name).pipe(JobApi.addGroup(group), ...)` aggregates groups without
routing or infrastructure. Assembly snapshots declaration structure, retaining exact
Schema and installation identity, without freezing caller-owned values. Earlier and
sibling catalogs stay unchanged. Names must be unique; duplicate name/version pairs
across groups fail rather than selecting a handler. Repeated aliases and differing
versions are valid. An empty catalog can be assembled but cannot run a worker.

`JobGroup.handlers(group, handlers => ...)` installs one existing group.
Chain `handlers.handle(alias, implementation)` for every alias exactly once; return
the complete builder directly or through an Effect. Builders are immutable. Unknown,
duplicate, missing and foreign implementations fail static checks where knowable
and typed Layer configuration validation for JavaScript/type bypass. A union-valued
alias does not establish that every possible member was implemented. Each handler
infers its exact decoded payload and context and returns `Effect<void, JobFailure, R>`.
Callback build E/R, handler R and Schema decoding services remain in Layer E/R.
Dependencies yielded by the callback are acquired once per Layer acquisition;
invocations retain individual Scopes. There is no public record installer or shim.

Worker construction accepts the complete catalog and requires every group's installed
service plus JobStorage. All groups share one execution engine and each configured
queue's permits across parallel drains. Group names/aliases add no prefix to durable
identity or artifacts. Separate same-shaped group declarations remain structurally
indistinguishable in TypeScript but have distinct runtime Context keys: supplying an
unrelated installation fails safely through worker configuration E. Reuse the exact
declaration used by the worker. Construction starts no polling, claim or migration.

## Worker and execution limits

Queue concurrency belongs to the worker instance and is shared across concurrent
drains of that instance. Drain options describe a single invocation: bounded
claims and bounded recovery. Concurrency is not set by the first drain call and
cannot be changed accidentally by a later call.

Recovery invoked by a queue drain is scoped to that queue. Any global maintenance
operation is separate and explicit. Existing ownership fencing, original-token
reconciliation and bounded unknown-outcome handling remain mandatory.

Graceful shutdown stops new claims and awaits existing executions within a finite
grace period. Forced shutdown may leave unknown outcomes for lease recovery. No
shutdown result promises that external side effects did not happen.

`JobPolling.layer` owns graceful shutdown through its application Scope. It first
quiesces admission loops, then gives started executions one shared
`shutdownGrace` (a whole-millisecond `Duration` from zero through five minutes,
defaulting to 30 seconds). `Duration.zero` requests immediate interruption. After expiry, remaining execution fibers are interrupted before
provided worker resources close. Admission/control/release and handler finalizers
must be finitely bounded and interruption-cooperative; no timer hard-kills arbitrary
uninterruptible or native code. In-flight claims can remain unknown. Direct bounded
drain interruption keeps its immediate scoped-interruption behavior.

## Policy, codecs and errors

The configured storage owns one finite response budget. Worker construction uses
that same budget, not a second caller-supplied copy. New jobs are rejected before
insertion when policy cannot reserve attempt timeout plus response budget.
Historical configuration incompatibility is distinguished from payload corruption.
Any automatically derived lease includes meaningful headroom for claim/commit and
scheduling; simple equality with timeout plus reserve is not sufficient.

The artifact codec is library-owned. Custom domain encoding and encryption use
Schema transformations with explicit services. Remove per-definition artifact
encoder overrides and per-handler decoder arguments rather than preserving an
extension point that operators do not honor. Enqueue, execution and operator
redrive use the same artifact semantics.

Static unsupported Schema structures are diagnosed while declaring or building
the group, before accepting production traffic. Errors distinguish unsupported
declarations, invalid input and invalid durable artifacts. Diagnostics can expose
static Schema paths and declaration names, never private payload values.

Use `retryBefore` for the retry-scheduling cutoff, not an apparent execution
deadline. Use `finalizedAttempts`, `maxFinalizedAttempts` and
`nextFinalizationNumber` rather than claiming to count every handler invocation.
The ordinal is `finalizedAttempts + 1` and may repeat after unknown outcomes.
Retain physical `attempts_made` and JSON `maxAttempts` through the storage codec.
Preserve counter arithmetic and recovery semantics;
do not add or change a delivery budget merely as a naming cleanup.

## Transactions and persistence guarantees

Joined enqueue requires the exact application's active storage transaction, never
an implicit second connection or independently committed consequence. A callback
bridge supplies an invocation-bound producer based on its already validated
transaction. It must not advertise ambient production and then reject it because
the adapter only supports explicit handles. Escaped operations fail after callback
exit, before payload preparation. Standalone production remains explicit and
rejects active parent transactions.

Integrity conflicts must prevent committing partial business consequences even
when the typed conflict is caught. Persistence qualification must establish a real
rollback-only mechanism or equivalent transaction-owner enforcement. PostgreSQL's
deliberate SQL error is not a portable SQLite implementation. Unknown commits
remain unknown; absence of a receipt never authorizes replay.

## Wakeups and future storage

`JobSchedule` provides bounded observations of the next availability and expired
lease recovery time including the one-second clock margin. These are hints, not
proof that no concurrent insertion can occur. External wake notifications require
a repair mechanism. Alarm ownership remains explicit and exclusive.

SQLite and DO SQLite require separate transaction and runtime qualification.
DO `transactionSync` cannot run arbitrary asynchronous Schema services; the async
storage transaction route or a separately prepared synchronous write route must
be tested. A job in DO SQLite cannot atomically accompany business writes in a
different PostgreSQL/D1 database. No new persistence support claim follows from this
redesign alone.

## Job API refinements

`Job.make({ name, version?, payload })` returns a lazy
`Effect<JobDefinition<Payload, Name, Version>, InvalidJobDefinition>` with no
constructor services. Omitted version is exactly `1`; optional version variables
include `1`. A job contains only its name, version and payload Schema. Routing,
policy and production methods belong to the producer. The standard artifact codec
is fixed; Schema owns transformations and encryption.

### Lazy setup and shared application definitions

`JobPayload.encrypted`, `Job.make`, `JobProducer.make` and `JobPolicy.make`
validate in their typed Effect channels. `JobProducer.withSlot` composes the
producer Effect through `Effect.flatMap`. Calling these constructors starts no
validation, encoding, key lookup, SQL, worker or background activity. Each
execution reads and snapshots caller configuration into fresh owned values;
previous snapshots remain unchanged. Encoding/decoding services stay on the
subsequent operations. Encrypted callbacks retain their original receiver.

Compose setup once in an application-owned Effect/Layer, and reuse the same
memoized definitions graph for producers, catalogs and handler installation.
Pure `JobGroup` and `JobApi` declarations stay synchronous and inert. There is
no hidden `runSync` adapter or public mutable registry.

### Names, bindings and policy

The public contract spelling is `name`. Physical PostgreSQL remains `jobs.kind`;
Drizzle exposes `name: text("kind").notNull()`. Signed cursor encodings keep their
durable `kind` key through an explicit Schema map. Identifier values are unchanged;
no row rewrite, migration or reset follows from the public spelling.

```ts
const DefinitionsProgram = Effect.gen(function* () {
  const invoice = yield* Job.make({ name: "invoice.generate", payload: Invoice })
  const producer = yield* JobProducer.make("order.place").pipe(
    JobProducer.withSlot("invoice", invoice, { queue: BillingQueue })
  )
  return { invoice, producer }
})
// Use the installed definitions rather than rerunning setup per request.
definitions.producer.enqueue({
  slot: "invoice",
  operationId: "submission-1",
  payload: { invoiceId: "invoice-1" }
})
```

Empty producer declarations are valid and have no legal typed enqueue slot.
Each `withSlot` addition snapshots only its new binding, preserves earlier values
and exact payload/service types, and rejects known duplicate names statically and
every duplicate through `JobDeclarationError` when setup executes. There is no
record constructor, `build`, `replaceSlot`, producer `identity` method or job-level
enqueue method. Low-level `ProducerIdentity` remains a structural persistence
contract; it does not prove a slot association.

A fixed `{ queue }` binding forbids an enqueue `queue` property, including
`undefined`. A nonempty `{ queues: [first, ...rest] }` binding requires a member
queue-name string on every enqueue, including singleton choices. Both/missing
routing declarations, duplicate names and `defaultQueue` fail typed setup.
Routing and complete optional policy replacements are snapshotted before
asynchronous encoding, after transaction authority checks. Omitted policy uses
`defaultPolicy`; workers use only persisted policy. Matching duplicates compare
job name/version and semantic payload, excluding queue/policy/availability, and
retain the first complete durable configuration and artifact. Changed job/version
or semantic content conflicts. This does not provide exactly-once external work.

Yield `JobApi.make(name).pipe(JobApi.addGroup(group), ...)` to assemble an immutable catalog.
`JobGroup.handlers(group, handlers => handlers.handle(alias, handler))`
requires complete handler coverage. Worker construction requires all catalog group
installations and one configured `JobStorage`, with shared queue concurrency and
one response budget. Queue-scoped recovery and read-only bounded `JobSchedule`
remain explicit; polling shutdown has finite grace. There are no public Consumer,
Registry, Plan or old Runtime compatibility exports.

Retry configuration uses the typed `Policy.make({ retry })` construction in
[retry-policy.md](retry-policy.md). Stored `maxAttempts`/`attempts_made` keys map to
public `maxFinalizedAttempts`/`finalizedAttempts`. Upgrade readers before producing
new BackoffV1/ProportionalV1 rows; old fixed-delay rows retain their semantics.

### Diagnostic codes

Import `* as FailureCode` from `effect-jobs/FailureCode`. Define application
catalogs before startup with `FailureCode.define({ busy: "provider_busy" })`.
Values retain their literals and the validated `FailureCode` brand; outcome
constructors take branded codes and do not repeat code validation. Retry cutoff
validation is independent. `FailureCode.parse(dynamic)` returns an explicit Result.
Catalog definition reports the offending entry and expected grammar without the
supplied value. Grammar is 1–128 ASCII characters `^[a-z0-9][a-z0-9_-]*$`.
Codes are diagnostic identifiers, not provider messages or private identifiers;
syntax validation cannot prove privacy. Stored codes are validated independently
of current catalog membership. Existing SQL/Drizzle fields are unconstrained text;
no database migration is needed for the expanded Schema boundary.

### Schema-bound encryption

`JobPayload.encrypted({ schema, codec })` returns a lazy
`Effect<Schema.Codec<...>, InvalidEncryptedSchema>` with constructor R=never.
The success value is a native Effect Schema transformation.
The app codec declares an identity JSON envelope Schema with an own required
`fingerprint`, and these operations:

```ts
interface EncryptionCodec<Encoded, Envelope extends Schema.Codec<unknown>, RE, RD> {
  readonly envelope: Envelope
  readonly seal: (
    value: Encoded
  ) => Effect.Effect<Envelope["Type"], JobEncryptionError, RE>
  readonly open: (
    value: Envelope["Type"]
  ) => Effect.Effect<Encoded, JobEncryptionError, RD>
}
```

Domain validation/encoding precedes seal. Open returns encoded domain data before
Schema decoding/validation. The helper propagates independent encoding/decoding
services. Multiple fields may have independent codecs/key Layers. Native structs,
arrays, optionals and unions with consistent declared encryption coverage are
supported. Recursive schemas, encrypted-within-
encrypted and unsupported protected mappings reject explicitly. Envelope transforms,
records and tuples are unsupported. The decoded handler receives domain fields,
never an envelope or codec wrapper. All encrypted fields open before invocation;
this provides no selective authorization. Admin/listing paths do not decode.

Encryption, allowlisted key selection, authenticated envelopes, canonical content
and stable keyed fingerprints are application responsibilities. No library crypto
algorithm, unkeyed sensitive-content hash or automatic key rotation is supplied.
Separate encryption and fingerprint key lifecycles; keep the fingerprint key
stable and retain old decryption keys while retained artifacts need them.
The fixture qualifies local AES-256-GCM/HMAC behavior, not all application codecs.
No cryptographic correctness or cross-field/AAD binding follows from this helper.

The first version uses application Layers loading/validating env/config keys before
worker startup. Missing/invalid configuration fails app initialization. Modules and
`Job.make` do no key lookup. Seal/open resolve typed services lazily. Remote KMS
unavailability/retry is outside this contract; no `JobPayloadUnavailable`, persisted
Retry or pre-handler infrastructure attempt consumption is introduced. Malformed/
tampered artifacts and invalid opened domain data follow existing bounded decode/
isolation semantics. Defects, interruption and timeouts keep existing worker behavior.

Encoded ciphertext and semantic projection each retain the 64 KiB bound, depth 32,
16 protected subtrees and a 1,024-byte UTF-8 limit on codec paths. Projection excludes encrypted
content/randomness and uses only the app fingerprint; it is not authentication.
Local encryption may run inside the owning transaction: apps must keep codec work
bounded and account for lock duration. `protected(schema)` remains independently
useful for already-protected envelopes and custom codecs.

### Native transactions

`PostgreSqlNative.layer({ client, operationTimeout })` supplies the adapter
for the application's SAME native `PgClient@4.1.0`. `PostgreSqlJobs.layerNoDeps`
provides `PostgreSqlJobs`, `JobEnqueue`, `JobOperators`, `JobStorage` and `JobSchedule`. Public
`client.withTransaction(body)` owns the transaction; Drizzle schema/queries run
in that same client/Context. `db.transaction` retains its upstream type limitation
and is excluded from positive qualification, without a local type correction. `producer.enqueue(input)` requires it; it has no transaction
argument or implicit fallback. Jobs/domain/receipts must share the same source.

`jobs.withTransaction(() => producer.enqueue(input))` delegates explicit manager
join-or-establish and supplies the producer service. `enqueueStandalone(input)`
owns bounded preparation plus atomic job/payload/dedup insertion, rejects an active
configured-client transaction and resolves after acknowledged commit. Unknown
outcomes remain unknown, without replay. The application owns pool, migrations,
and finite native control/release timeouts. The library body/query deadlines do not
promise a network timeout for an uninterruptible native transaction finalizer.
Escaping the owning callback with retained/forked context is unsupported.
Nested transactions/options/isolation are not automatically Drizzle-equivalent.
A+B strict/exactOptional source checks use approved dependency skipLibCheck:true;
C remains separately recorded known upstream FAIL and is nonblocking.

Generic producer errors are bounded `JobPersistenceError` values with transaction
misuse reason and `NotCommitted | Unknown` knowledge. Schema services remain in
E/R composition. The native adapter's structural input type does not qualify other
SQL drivers. Explicit-handle adapters retain `enqueueInTransaction` and their
invocation-scoped bridge, independently of native convenience. Worker ownership,
fencing, attempts, recovery and cleanup remain unchanged.

### Application-owned Drizzle indexes

`makeJobTables({ extraIndexes: jobs => [index(...).on(jobs.state, jobs.id)] })`
accepts only IndexBuilder entries and actual typed required jobs columns. Partial
indexes, order and supported expressions use the pinned Drizzle API. Library
columns/constraints/default indexes remain present; payloads are not extended.
`mapping` remains names-only. Application index names must be unique schema-wide;
neither the library callback nor `getTableConfig` promises fail-fast name collision
validation. Drizzle/application migration generation owns these extra indexes.
`PostgreSqlSchema.migration` remains baseline-only and readiness does not require
application indexes. No dashboard/query/index performance recommendation is implied.

The earlier index qualification used ORM `1.0.0-rc.5-169397b` and migration tool
`drizzle-kit@1.0.0-rc.5-5935859`: generated DDL/snapshot contains custom and mandatory
indexes; unchanged repeated generation proposes no drop. Upstream full strict
Drizzle declaration failure remains separately reported, not declared fixed.

### Typed setup and job addressing

Build a domain's declarations in one setup Effect. Queue, group and catalog
validation report typed failures in that Effect. Use the resulting group both
for handler installation and catalog composition.

```ts
const makeOrderJobs = Effect.gen(function* () {
  const ordersQueue = yield* JobQueue.make("orders")
  const sendConfirmation = yield* Job.make({
    name: "orders.send-confirmation",
    payload: Schema.Struct({ orderId: Schema.String })
  })
  const placeOrder = yield* JobProducer.make("orders.place").pipe(
    JobProducer.withSlot("confirmation", sendConfirmation, { queue: ordersQueue })
  )
  const confirmations = yield* JobGroup.make("confirmations", {
    confirmation: sendConfirmation
  })
  const catalog = yield* JobApi.make("orders").pipe(JobApi.addGroup(confirmations))
  return { ordersQueue, placeOrder, confirmations, catalog }
})
```

Use `JobGroup.handlers(group, build)` in place of
`JobApiBuilder.group(catalog, name, build)`. Use
`yield* JobApi.pick(catalog, ["confirmations"])` to select existing groups.
Both the full and picked catalogs use the same installation key for each
selected group. A separately constructed group gets a distinct key.

Import the `JobAddress` type and Schema from `effect-jobs/JobIdentity` in
place of `CatalogIdentity`. The three identities serve different purposes:

- The job contract is `{ name, version }` and binds a payload Schema.
- The job address is `{ queue, name, version }` and tells the worker where the
  job is routed and which implementation to use.
- The enqueue deduplication key is `{ operation, operationId, slot }`.

For example, enqueue `invoice.email` version 1 on `billing` with operation
`invoice.issue`, operation ID `req-42` and slot `email`. A replay with the
same deduplication key, job contract and payload targeting `billing-priority`
returns `AlreadyPresent` with the original job ID. The job remains on
`billing`. The stored fields and schema are unchanged by the rename.
