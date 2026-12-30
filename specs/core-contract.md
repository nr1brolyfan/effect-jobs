# Portable contracts — 0.2.0

Use the [execution contract](execution.md) for transaction boundaries,
telemetry and maintenance. These rules apply to the [root exports](../src/index.ts)
`Job`, `Jobs`, `Policy`, `Retry`, `Trigger`, `Run` and `Payload`.
For old data use the [alpha.6 core contract](https://github.com/nr1brolyfan/effect-jobs/blob/e3b574f5dc34b5bb1d788e5499e54d60b7ce8038/specs/core-contract.md).

## Declaration and installation

- `Job.make(name, options?)` defaults to version 1, queue `default`,
  `Schema.Void` input and success, and `Schema.Never` error. Names for jobs,
  groups, queues, shared policies and SQL namespaces match
  `^[a-zA-Z][a-zA-Z0-9._/-]{0,127}$`. Versions are positive signed 32-bit
  integers. Treat name and version as a durable schema and behavior contract.
- `Jobs.make(name).pipe(Jobs.add(job), Jobs.add(group))` composes immutable
  catalogs. `group.handlers(...)` requires complete, non-overlapping bindings.
  `Jobs.client(jobOrGroup)` installs the producer and handle service.
  Reuse the actual declarations in each process: membership checks object
  identity locally. Storage matches name and version across processes.
- `Jobs.worker(...entries, options?)` accepts handlers from `job.handle`,
  group installations and static triggers. Installation validates contracts,
  policies, duplicate identities and trigger bindings. A worker needs at least
  one handler. Deploy subsets deliberately; unhandled versions can remain
  outstanding indefinitely. Check [coverage](execution.md#queue-diagnostics).
- Provide the same `Jobs.Store` to collaborating services. For isolated tests
  use `import * as TestJobs from "effect-jobs/testing"` and `TestJobs.layer`
  or reuse the service from `yield* TestJobs.make` across installations.
  Memory defaults to standalone and [SQL](drizzle-compatibility.md) to joined
  production. Both use the [invocation's Effect Clock](execution.md#clocks).

See [catalog validation](../src/core/Catalog.ts), [job definitions](../src/core/Job.ts)
and [contract tests](../tests/execution/Contracts.test.ts).

## Submission and observation

`job.submit(input, options?)` requires `Jobs.Client` and input encoding
services. Void input can be omitted; pass `undefined` before options.
The Effect returns a `Run.Submitted` handle. Its `submission` describes this
call: `Inserted` created the run, `Existing` reused a matching keyed run.
Unkeyed submissions always insert. Both outcomes are provisional until the
outermost commit. Observe the handle outside the producer transaction.

| Option | Rule |
| --- | --- |
| `key` | Optional, 1–256 UTF-16 code units without NUL or unpaired surrogates. Omission requests a fresh run. |
| `at` or `delay` | At most one. A UTC `DateTime.Utc` or epoch milliseconds sets absolute availability. Delay is relative to the submission clock sample and defaults to zero. Past times are eligible immediately. |
| `deadline` | Strictly after both the sample and availability. At equality the run is ineligible, including while paused. |
| `priority` | Signed 32-bit integer, default zero. Higher values sort first among eligible candidates. |
| `metadata` | JSON object, up to 4,096 canonical UTF-8 bytes. Exposed to the handler. Keep secrets out. |

[Time values](../src/core/Time.ts) use integer milliseconds from 0 through
253402300799999. Duration inputs must resolve to whole milliseconds; use
positive values unless zero is allowed. Validations run even for duplicates.
Within the same namespace, name, version and ordinary key, a different
semantic projection fails with `Conflict` (`key`). An equal projection
returns the original ID without changing metadata, priority, queue, times
or lifecycle. Workflow and trigger keys have separate internal prefixes.
See [submission encoding](../src/core/Codec.ts) and [insertion](../src/storage/Records.ts).

`job.run(id)` reconstructs a handle without reading storage. Reconstructed
handles and manual successors have no `submission` field. `exists` reads the
current namespace and returns false for a missing, purged or mismatched run.
Catalog, storage and transaction errors propagate. `status` and
`progress` read current projections; `children` streams child statuses.
`await` polls until terminal and needs success and error decoding services.
It decodes `Succeeded`, fails with the declared domain error for a stored
domain rejection, and reports `RunFailed` for other terminal outcomes.
Access and decoding can independently fail. A missing, purged or mismatched
run cannot be read as a result. Interrupting observation leaves execution
alone. See [handles](../src/core/Handle.ts), [events](postgresql-attempt-history.md)
and [control semantics](operator-contract.md).

Handler `retention.success` defaults to 24 hours and `retention.failure`
to seven days for every other terminal state. Each accepts a finite duration
including zero or `"forever"`. A run terminated before routing uses seven
days. These windows begin at termination. Allow enough time for deduplication
and result readers. A due `cleanupAt` permits [explicit deletion](execution.md#bounded-cleanup);
it does not itself make the result unreadable.

## Codec boundaries

Use JSON-encodable schemas and provide transformation services explicitly.
The [input codec](../src/JobPayloadCodec.ts) bounds canonical payload and
semantic projection separately at 65,536 UTF-8 bytes each. Depth is limited
to 32, protected subtrees to 16 and schema paths to 1,024 UTF-8 bytes.
Object key order is immaterial; array order matters. Finite fractions are
valid. Use explicit encodings for exact decimals and non-JSON domain types.
Workers validate stored artifacts before invoking handlers. Each encoded
success or domain error is limited to 65,536 bytes.

`Payload.protected(schema)` marks an already sealed subtree with a required
own `fingerprint`. Only that field contributes its protected content to
semantic comparison. `yield* Payload.encrypted({ schema, codec })` constructs
a schema using application `seal` after domain encoding and `open` before
domain decoding. The envelope must be an identity JSON object schema with
required fingerprint. Avoid nested protection, recursive encrypted schemas
and unequal encryption coverage across union branches. Validate key services
before accepting work: routing can decode even future inputs and an attempt
decodes again. See [payload schemas](../src/JobPayload.ts) and
[key ownership](architecture-decisions.md#d5--application-owned-protection).

## Dispatch and allocation

`Jobs.drain({ limit?, budget? })` runs one pass. Recovery and trigger
processing precede routing and claims. `limit` bounds starts (default local
capacity); capacity and limit are each 1–1,000. The pass also bounds candidate
scans. `exhausted` can mean a time, claim or scan limit. Zero starts can mean
contention. Use `observedAt` and `nextWakeUp` for relative waits and continue
sweeping. `Jobs.run` polls until interrupted or failed. Defaults: capacity
10, poll interval one second, shutdown grace 30 seconds. Interruption stops
new dispatch and gives active work time to settle. Unfinished leases need
[recovery](retry-policy.md).

The [worker](../src/core/Worker.ts) routes decoded input before claiming.
Routing persists settings, resolved keys and handler queue override. An
unrouted submission still depends on the next compatible installation.
Keep routing deterministic, interruptible and safe to repeat. A worker can
decode several inputs concurrently, pass a slow decoder to reach independent
work, or interrupt a speculative decode and try it again. Interruption alone
never records `InvalidData` or interrupts unrelated work. A self-interrupted
decoder does not wake an idle worker ahead of its next poll. `Jobs.run` can keep
up to `capacity + 1` suspended decoders between polls. When slots fill, the
worker rotates speculative inputs first, then the oldest due decoder. Repeated
sweeps allow longer turns so a poll interval does not become a codec timeout.
`Jobs.drain` closes outstanding decoders before returning; set a budget to
bound a pass when codecs can block. Allow for both routing and decoding the
claimed input. No claim is taken during routing.

Workers sharing the same Store instance can skip duplicate routing and
dispatch attempts for the same run revision on overlapping pages. They take
work as slots become available; a slow handler cannot reserve the rest of
its page. This is a local scheduling hint. Closing a page drops its hints,
including on failure or interruption. A new revision is eligible immediately.
Separate stores and processes still compete through storage. Only the locked
checks authorize a claim; local scheduling never grants ownership.

Attempts run in their own scopes outside SQL. Handler finalizers see the
handler's exit before classification. A handler that interrupts itself leaves
its lease for recovery while other runs can finish.
`Job.Current` supplies `id`, one-based `attempt`, `metadata`,
`checkCancellation` and `progress({ completed, total, failed? })`. Counts
are nonnegative integers with completed plus failed at most total.
Progress is observational; persist resumable business state separately.

- Handler limits and a shared `Policy.make(name, limits)` apply together.
  Use identical definitions wherever a policy name is shared. Concurrency
  limits active claims; rate limits charge each admitted start, including
  retries. Both can partition by an input-derived key. Coordination extends
  only across the same storage namespace. Limits and bursts are 1–100,000.
- Fixed windows align to multiples of `per`. Token buckets refill at
  `limit / per`, with `burst` defaulting to `limit`. Only token buckets
  accept `burst`. Each stored meter clamps its accounting time to at least
  its last sample, so a backward jump cannot reopen an earlier window or
  refill the same interval twice. Cleanup discards idle meters and their
  time history. A denial can move availability forward without a claim.
- Candidates sort by descending priority, ascending availability, then
  insertion sequence. `ordering: "fifo"` uses the first concurrency rule's
  key or the job identity without one. Earlier unfinished members, including
  delayed, paused and retrying runs, block that key. Earlier unrouted runs of
  the same contract can also block allocation. For a shared FIFO policy this
  includes other contracts in the worker's catalog until routing determines
  their keys. Registering a children plan releases the parent's FIFO position.
  A serial successor waits outside FIFO while the earlier occurrence has
  unfinished children. This lets two families use each other's keys.

See [claims](../src/storage/Claims.ts), [meters](../src/storage/Limits.ts),
[ownership tests](../tests/execution/Ownership.test.ts) and
[clock tests](../tests/execution/Clock.test.ts).

## Recurrence

Install `Trigger.make(id, options)` with its handler or use
`Trigger.upsert({ id, ...options })` with a client. Choose `every` or
`cron` (default zone UTC). Intervals begin at `startsAt` or one period after
installation. Cron uses Effect Cron and the supplied zone. `endsAt` includes
the logical occurrence at equality. Jitter postpones delivery without
changing identity. `limit` counts emitted occurrences. The cursor and
submission commit together.

All static schedules in one worker installation commit together. An identical
static installation preserves pause, cursor and sampled jitter.
A different definition under that ID fails static installation. Dynamic
replacement recalculates the schedule and preserves pause, emitted count
and the last processed logical occurrence, including skipped occurrences.
Changing job versions or purging old runs cannot replay that history.
Use a new trigger ID to start an independent schedule. Keep encoded
definitions stable, including any randomized envelope. `Trigger.get(id)`
exposes `pause`, `resume`, `remove` and `nextRun`; paused or exhausted
schedules report null. These controls leave existing runs intact.
Removal discards the cursor. On reinstallation a retained occurrence of the
same job version still counts toward the limit and keeps its original input.
After cleanup or a version change that protection is gone. Pause or update a
trigger in place to preserve the cursor.

Once a later logical occurrence is due, `missed: "latest"` coalesces to it,
`"skip"` advances past it and `"catch-up"` processes occurrences in bounded
passes. `overlap: "skip"` suppresses a run while earlier work is unfinished;
`"allow"` permits overlap, `"queue"` serializes claims and `"replace"`
requests cancellation of active owners and cancels superseded pending runs.
Replacement scans large backlogs in bounded pages before submitting the new
serial occurrence. Pending runs and their children cannot be claimed between
cancellation pages. Once cancellation starts, the chosen logical occurrence
survives later missed slots. An active claim must settle or be recovered first.
Defaults are `latest` and `skip`. See [schedule arithmetic](../src/core/Schedule.ts),
[trigger transactions](../src/storage/Triggers.ts) and
[trigger tests](../tests/execution/Triggers.test.ts).
