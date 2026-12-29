# Parent–child flows for effect-jobs

Status: design proposal, not an accepted decision or available API. This would add a
focused follow-up to D1, not retroactively change the extraction scope.

## Decision

A flow is a versioned **parent job with two phases**: plan a bounded set of children,
then collect their terminal outcomes. A parent has one `JobId`, one producer identity
and one persisted job policy. A child is an ordinary job with its own lease, retries,
queue and `JobId`. Both use the existing worker. A waiting parent has no lease or
worker permit. This is a fan-out/join, not a workflow interpreter.

V1 supports PostgreSQL (including Hyperdrive) and DO SQLite. One flow lives in exactly
one configured jobs store and, for SQLite, one object. Queues and workers can differ;
databases, mappings, and object instances cannot. A single-store transaction makes
child settlement and join readiness inseparable. No outbox, dependency sweeper,
Cloudflare Workflows dependency or cross-store consistency protocol is needed.

Use a regular slot for independent consequences and a transactional handoff for a
simple chain. Use a flow when a parent must wait for, inspect, or combine many outcomes.

## Experimental PostgreSQL API

Declare the flow and install its handlers using the portable `JobFlow` module. Use
an isolated mapping with `PostgreSqlFlow`. Apply the base jobs DDL followed by
`PostgreSqlFlow.migration(mapping)` in an application migration. Do not mix flow
and ordinary runtime instances on that mapping.

```ts
const RenderPage = yield* Job.make({
  name: "reports.render-page",
  payload: Schema.Struct({ reportId: Schema.String, pageId: Schema.String })
})

const BuildReport = yield* JobFlow.make({
  name: "reports.build",
  version: 1,
  payload: Schema.Struct({ reportId: Schema.String, pageIds: Schema.Array(Schema.String) }),
  children: {
    render: {
      job: RenderPage,
      queue: RenderQueue,
      result: Schema.Struct({ objectKey: Schema.String })
    }
  },
  join: "allSucceeded"
})

const handlers = yield* JobFlow.handlers(BuildReport, ReportsQueue, {
  fanOut: (input, plan) => Effect.succeed([
    plan.group("render", input.payload.pageIds.map((pageId) => ({
      key: pageId,
      payload: { reportId: input.payload.reportId, pageId }
    })))
  ]),
  collect: (input, results) => publishReport(input.payload.reportId, results, input.context.jobId),
  children: { render: (input) => renderPage(input.payload, input.context.jobId) }
})

const pg = yield* PostgreSqlFlow.make({ ...mapping, operationResponseBudget })
// Explicit application handle; the outer transaction owns commit.
yield* pg.joinTransaction(handle, BuildReport, (enqueue) => enqueue({
  operation: "reports.request", operationId, queue: ReportsQueue, payload: { reportId, pageIds }
}))
const worker = yield* pg.worker(handlers, {
  queues: [{ queue: ReportsQueue }, { queue: RenderQueue, concurrency: 8 }]
})
yield* worker.drain(ReportsQueue, { maxJobs: 20 })
```

- `JobFlow.handlers` requires both phases and each configured child alias. Child
  handlers need no flow API. Their success type comes from the declared result Schema.
- `fanOut` returns zero or more groups built by `plan.group(alias, items)`. Each alias
  can appear once per plan, `[]` means no children, and the same key can be used under
  different aliases. Proposed alias/key bound: 1–60 ASCII characters, lower-case
  letters, digits, dot or hyphen, starting with a letter or digit. The builder
  correlates alias and payload type. It only constructs a plan; it cannot enqueue or
  finalize. Validate the entire plan, including unknown runtime input, before publishing
  any children. Queue and optional complete policy are fixed per child binding; no
  per-item routing, scheduling, or policy overrides in v1.
- `joinTransaction` validates the active handle before preparation; `withTransaction`
  delegates join-or-establish to the application adapter. Matching requests return the original ID and
  never reset a phase, replace a plan or move jobs between queues. The immutable parent
  contract mode participates in integrity checks. Breaking changes to child bindings,
  join behavior or port types require a new parent version; changed child result Schema
  requires a new child version. Keep handlers for in-flight versions until drained.
  Child claims match the persisted parent queue, name and version as well as
  the child's own catalog. Sharing a child queue across parent versions does not
  let either worker claim the other's children.
- `collect` returns `void` in v1; the application can persist its report using the
  parent `JobId` as an idempotency key. Result-bearing linked children persist their
  validated result on success. Standalone result jobs are not in this slice. The API exposes result values
  through the join reader, not through a new generic await/poll API. No new failure
  Schema or arbitrary cause storage: terminal failures expose their safe codes only.
- Schema encoding/decoding and handler service requirements remain in Effect types.
  A flow worker requires the integrated storage capability at construction; a generic
  store or scheduling/inspection Layer cannot be overlaid to fake atomic flow support.
  Like `JobWorker`, flow workers take explicit `queues` configuration. Concurrency is
  local to each configured queue in that worker instance, defaults to `1`, and is
  independent of the number of jobs allowed per drain. A worker can configure just
  the queues it drains; every configured queue must have a handler in the installation.
  The parent drain only uses the child contract and result codecs to join. The
  current `JobFlow.handlers` installation still requires each child's callback,
  even when the worker only drains the parent queue.

### Results and inspection

`results.summary` is a sealed set of counts (`total`, `completed`, `dead`, `isolated`,
`cancelled`, `pending: 0`) passed to `collect`; reading it incurs no additional query.
`yield* results.page({ child: "render", limit: 16, cursor })` returns typed outcomes
in persisted plan order. On `Completed`, a result-bearing child has a decoded `result`;
on `Dead` or `Isolated`, it has a safe `failureCode` (nullable if there is no trustworthy
code); `Cancelled` is distinct. Picks are correlated by alias. Pages have both row and
encoded byte limits and may be short; only absence of a next cursor means end. Cursors
are scoped to the parent, alias and sealed plan, and confer no authority.

The experimental PostgreSQL and DO SQLite runtimes expose `inspect(flow, parentJobId)`
without installing handlers. It returns an `Option`: `None` for a missing root,
an ordinary/linked job ID, or a root of a different name, version or join policy.
IDs containing NUL return `None` before contacting either backend; generated root
IDs never contain NUL.
Invalid input, inconsistent stored metadata and backend unavailability are typed
read failures, not empty progress. `Some` contains the root's persisted phase and
job state, counts (`total`, `settled`), and live child metadata ordered by the
published plan. Each child has its alias, key, job state, finalized attempt count,
safe failure code, and `retryAt` only while `RetryScheduled`. Timestamps use Unix
epoch milliseconds. `updatedAt` refers to the root row, not the last child update.
Before fan-out commits there are zero published children; a waiting parent can
have active or retrying children. `Collect` does not mean the parent job itself
has completed. The read uses one snapshot without locks on jobs or any writes;
its size is bounded by the 128-child plan limit. A later call can see new progress
or `None` after cleanup. Call it after application/producer commit.

Inspection does not return input or result artifacts, grant permission to read,
or take a worker lease. The application owns admission and tenant authorization.
External paged access to sealed result values remains separate from inspection;
`collect` continues to use its existing fenced reader. Large
outputs belong in app-owned storage (e.g. R2); return a small reference and retain the
object for at least as long as readers need it. Reuse bounded Schema codecs and explicit
application-owned protection; a result Schema is not automatic encryption.
Inspect waiting age and child queue readiness separately from the parent's runnable
backlog; a waiting parent with a missing child consumer should not look like a healthy
empty deployment. Emit bounded phase/settlement metrics without job IDs as metric labels.

## Lifecycle and storage invariants

1. Claim the parent normally with its persisted `FanOut` phase. Run planning and
   prepare/validate all artifacts outside the write transaction, within finite execution
   budgets. The planner should be read-only or replay-safe; it can run again before a
   plan is committed. A malformed plan or unencodable result is an invariant failure,
   not a partially successful fan-out or child completion.
2. With the original parent lease/token/version, **atomically** insert the sealed plan,
   membership edges, all child jobs and their payloads, and advance the parent to
   `WaitingChildren` with the lease cleared. For an empty plan, queue `Collect` in the
   same transition. `WaitingChildren` is never claimable or eligible for expiry recovery.
   Persist the phase independently of `Pending`/`Active`/`RetryScheduled` so retries and
   recovery cannot accidentally return from `Collect` to `FanOut`.
3. Keep library-assigned opaque child IDs. Canonical membership identity is
   `(parentJobId, childAlias, childKey)`, independent of worker, attempt or child queue.
   Reuse the existing producer-identity column shape with one reserved internal operation
   (proposed `effect-jobs.flow-child`), `operationId = parentJobId` and a length-prefixed,
   injective alias/key slot encoding within the current slot limits. Reserve it at every
   application enqueue/redrive boundary and reject a pre-existing collision at migration;
   enforce membership uniqueness and a single parent per child structurally as well.
   The job ID, not the phase attempt number, is the stable key for external side effects.
4. Finalize a child's terminal transition, result artifact if any, and exactly one edge
   settlement atomically. Account for all terminal paths: success, explicit dead/isolate,
   retry exhaustion or cutoff, stall exhaustion, claim/recovery-time quarantine, and
   permitted operator cancellation. If a link and child ID are trustworthy but lifecycle
   metadata cannot be decoded, quarantine and settle `Isolated` without inventing a
   result or a failure code. If membership itself is corrupt, fail closed and surface
   a repair signal rather than guessing which parent to unblock.
   `OutcomeUnknown`, an unexpired lease and `RetryScheduled` are not settlements. Only
   the last edge seals the join and makes `Collect` runnable or ends the parent. Use
   one Effect Clock sample per accepted write after lock waits; confirmed child finalization
   must still have a valid lease. No user or network code inside a storage transaction.
5. In PostgreSQL, transitions touching a flow and child lock parent first, then child
   and membership; never let a recovery query take child row locks before acquiring
   parents. Split candidate selection from effects if needed; revalidate under lock and
   retain finite work/lock budgets. Claim-only operations can lock just the claimed row
   if they never subsequently acquire the parent. SQLite supplies the same atomic effects
   with one native synchronous transaction inside the same DO and a commit-ack barrier.
6. `publishPlan` and linked terminal writes include durable evidence of the exact owned
   transition. A lost response means `Unknown`, not rollback. Reconcile the original
   fenced command against durable evidence, even if the flow has already advanced; only
   an unchanged owned pre-state permits the existing bounded identical-write retry.
   Do not re-run the handler to resolve a lost acknowledgement or infer success from a
   terminal state alone. Publication and child settlement atomically extend a
   root-level cleanup hold to at least three operation response budgets from the
   write's database-time sample (write, reconcile, identical retry). Cleanup
   waits for both the hold and normal retention to expire. This is a bounded
   protocol window, not a promise to retain evidence indefinitely after an outage.

Both parent phases share the stored attempt/stall budgets: successful publication costs
no finalized attempt, failures in either phase use existing accounting, and park/resume
resets nothing. A parent can time out in `Collect` and retry that phase against the same
sealed outcomes; external writes still need application idempotency/reconciliation.
PostgreSQL's optional attempt history continues to record actual owned finalizations and
recoveries in their original transaction. Plan publication and store-driven join failure
are neither: do not fake a history attempt or use optional/expiring history as commit
evidence. Settlement/result persistence also works with history capture disabled.

| Join policy     | Once every child settles                                                 |
| --------------- | ------------------------------------------------------------------------ |
| `allSettled`    | Default. Run `collect` with all outcomes, including failures.            |
| `allSucceeded`  | Run `collect` only if all completed; otherwise end the parent as `Dead`. |

Empty plans satisfy both modes. `allSucceeded` failure uses a library-owned bounded code
and does not invent a finalized handler attempt. Neither policy cancels siblings. Manual
cancel of Pending/RetryScheduled children uses today's restrictions and settles the edge.
For flow parents permit existing cancellation only before publication, and refuse retry
acceleration while waiting. Refuse individual redrive of flow parents/children in v1: it
cannot silently reattach work or rewrite history. A deliberately new flow uses a new
business operation ID and requires the application's duplicate-effect decision.

The root/edges protect their child jobs and results from cleanup until root deletion; this
includes any application receipt holds. Root deletion removes flow history atomically,
then surviving child jobs follow their own cleanup policies. Preserve immutable child
origin to prevent detached history being redriven as a standalone job; no parent reference
may point to a deleted row. Non-terminal parents are never cleanup candidates. An infinite
root retention (including the existing default for `Dead`) can pin child history forever;
document and measure this rather than implying free cleanup. Cleanup needs a bound on
dependent work/bytes in addition to the parent row batch limit.

Candidate initial ceilings, to qualify on both databases: **128 children**, **512 KiB
aggregate encoded plan payload + semantic projections + keys**, and **8 KiB encoded child
result**, apart from fixed bounded row metadata. Pages have independent row/byte bounds.
Reject oversized plans before publishing any children; stop preparing when the cumulative
limit is crossed. Do not promise ten-thousand-child flows. Profile transaction statements,
hot-parent contention, cleanup cost and Worker memory before raising ceilings.

## Cloudflare and Alchemy

- **PostgreSQL + Hyperdrive:** keep domain state, jobs and joins in PostgreSQL. Reuse
  `examples/cloudflare-alchemy/src/Wake.ts`'s coordinator pattern: prearm before accepting
  new work; nudge after acknowledged commit; rearm before each bounded drain. Open the
  database resources per invocation. Use uncached scheduling/inspection reads and no
  session-local notification or locking requirement through Hyperdrive. The DO owns wake
  scheduling, not flow data. Split heavy child handlers into a separate deployed consumer
  if you need to keep the producer bundle or invocation load small.
- **DO SQLite:** put the root, all children and relevant local domain writes on the same
  named object. Use one owner of the native alarm, no network/async work inside native
  SQLite transactions, and the commit acknowledgement barrier before replying. Distribute
  flows across independent object shards, not the jobs of one flow across shards. Alchemy
  wires named resources and the app owns routing and per-object migration readiness.
- For both, a **wake is a hint, not an acknowledgement**. Every configured parent and
  child queue needs even-handed drain and recovery coverage without incoming traffic.
  A callback can rotate across a bounded configured set; separately deployed consumers
  can use scoped nudges for latency. Keep a finite repair wake even on `Idle`, missing
  timestamps, or a saturated observation; `WaitingChildren` itself is not due. The last
  child makes the parent visible in the ordinary `JobSchedule.observe` for its queue.
  Bootstrap existing routes on deploy. Where unattended recovery matters, an independent
  Cron watchdog checks a bounded, fairly paged app-owned list of active routes or shards;
  do not assume Cloudflare can enumerate all named DOs. It nudges the one alarm owner.
- Use finite concurrency, `maxJobs`, recovery limits and invocation timeouts. Configure
  claim budgets/policies with room for handler, finalization and rearm; a job-count cap
  alone is not a wall-clock limit. Stop claiming when another attempt cannot fit the
  configured invocation budget. For the initial recipe this can be conservative (known
  queue ceilings and a bounded number of attempts); no new universal timeout claim.
- Provide a maintained Alchemy recipe consuming the packed library. Keep Alchemy and
  Cloudflare imports outside portable core. Make Cloudflare Queues an optional later
  wake transport only; no dependency settlement or results in wake messages, and no
  assumption of notification delivery or order for correctness.

## Migration and qualification

Roll out flow schema, constraints, readiness and all state mutation paths together.
Application-owned DDL only. In particular, **an old worker can finalize a reused child,
and an old recovery worker can touch it even with a different supported catalog**. Stop
old writers, operators and cleanup before enabling flows in a shared store, or use an
isolated store/mapping for qualification. A new root version alone is not a rollout guard.
Reject unsupported storage at setup rather than falling back to plain execution. Add
schema/layout readiness for both engines and preserve ordinary-job behavior and packed
imports without platform peers. Keep Alchemy example pins aligned with release qualification.

Start with a vertical slice (one child alias, empty/nonempty plan, both join policies and
typed results) on real PostgreSQL, then the same conformance on workerd DO SQLite and a
packed Alchemy Hyperdrive recipe. Gates:

- Commit/rollback with domain write/receipt; invalid alias, duplicate key, byte and row
  ceilings publish nothing; typed payload/result and missing service compile negatives.
- Concurrent last completions, every terminal path, nonterminal retry/unknown, stalled
  parent recovery, `collect` retry without re-fan-out, lost replies after durable commits,
  stale ownership, cleanup racing read/settle, and stable pages without cross-flow cursors.
- Lost/duplicate wake, restart or eviction after fan-out and after last child commit,
  next alarm surviving failure, and both queues progressing without new HTTP traffic.
  Prove each persisted transition with storage oracles. Local workerd/Alchemy is not hosted
  Hyperdrive qualification; repeat the critical path and timeout checks in private staging
  before claiming hosted support.

The internal PostgreSQL slice validates the transaction boundaries without enabling
flows in `PostgreSqlJobs`. Its producer joins a qualified application transaction,
atomically inserts the root and its flow mode, and treats differing flow modes or join
policies under the same producer tuple as integrity conflicts. Publishing batches jobs,
payloads and memberships in one statement, then parks the parent in the
same owned transaction. An immutable prepared command owns a UUID publication receipt;
its exact receipt remains observable after the parent advances. A root lock serializes
child settlements and the bounded indexed membership checks that seal the join. The
slice persists bounded result artifacts for result-bearing linked children alongside their
terminal status and membership outcome. Reconciliation of a lost completion reply checks
the exact result and projection bytes. The flow definition binds each alias to its
result Schema; a collect callback can select an alias without providing a decoder.
The private adapter limits each page to 16 entries, each
with at most 8 KiB of result and projection combined. The flow-aware worker resolves the
persisted phase under the original ownership before running app code, uses the ordinary
bounded worker finalization protocol, and will not use an ordinary handler for a flow
root in this mode. Linked terminal finalization and expiry recovery share root-first
locking and settlement. Expiry recovery orders its bounded candidate set by root and
rechecks eligibility under lock. When Clock moves back before recovery eligibility,
the live row is skipped without isolation, settlement or recovery credit.
Flow-only recovery covers flow members on the queue across parent versions;
version-specific dispatch remains separate. Mixed recovery is restricted to
installed routes. An inconsistent slot at the head of a verified installed
route emits at most one `effect_jobs_mixed_expiry_repair_total` increment per
scan, without mutating that edge or consuming a healthy candidate's place.
Claim-time quarantine of linked invalid metadata fails
closed in this slice: the claim transaction already holds the child lock. Add a separate
root-first quarantine path before production qualification. Flow-specific readiness
verifies the exact configured layout and ordinary readiness rejects it. Operator
mutations of flow jobs remain unavailable. `cleanupFlows({ roots, memberships })`
applies both bounds, releases memberships atomically with deletion of an eligible root
and observes application-owned foreign-key holds. Detached children remain subject to
their own retention via `cleanup(limit)`. Summary reads and standalone results remain open.

The [local Alchemy/workerd probe](../examples/cloudflare-alchemy/README.md#local-qualification-and-development)
uses native DO alarms with the existing `makeWake` repair cadence and a disposable
PostgreSQL mapping reached through Miniflare's Hyperdrive emulation. After the last
child settles, the probe observes the unleased, runnable `Collect` phase in PostgreSQL
without sending a parent wake. Only read-only database queries follow; the alarm
must complete the parent and the invocation log must show one `collect` with both
typed results. The restart scenario stops the workerd host after the committed
`WaitingChildren` state, while both children are still pending. A fresh host on
the same alarm storage must drain both queues without another request. The same
PostgreSQL root and child IDs must complete with one invocation of each handler.
This covers a local orderly restart, not a crash, hosted Cloudflare/Hyperdrive,
or a DO SQLite flow store. The DO stores only Alchemy's wake metadata in these probes.

The first internal [DO SQLite slice](../tests/qualification/do-sqlite-drain/README.md#same-object-flow-publication)
stores the root and plan in a single native object, independent of PostgreSQL.
It covers atomic root/domain production and fenced plan publication. Native
workerd tests observe rollback after the second membership insert fails and
exact command reconciliation after a lost response at the `storage.sync()`
boundary. The published plan survives reopening the same object. Linked
finalization and terminal lease recovery settle the child in the same SQLite
transaction as the job write. The last edge also promotes the parent to
`Collect`, or marks it `Dead` under `allSucceeded` if any child failed.
Reconciliation checks both result artifacts and the exact finalization receipt.
The internal bounded DO SQLite worker runs both phases through the shared flow
engine. It reads pages under the active `Collect` lease, using plan ordinals and
the declared child result schema. Native workerd tests reopen the object after
the children settle, run `collect` without republishing, and observe typed pages
including a failed child under `allSettled`. Worker assembly and cleanup check
the bundled SQLite layout and active constraints without migrating. Opt-in
cleanup limits both root candidates and cascading membership deletions, respects
domain foreign-key holds, and leaves each detached child to its own retention.
The experimental `effect-jobs/DurableObjectSqliteFlow` entrypoint exposes the
bundled `ddl` for a new isolated object, `make(storage, options)`, scoped
`withTransaction(flow, (enqueue, write) => …)`, bounded workers and explicit
cleanup. The application owns migrations, routing and wake delivery. The
transaction result is acknowledged only after native `storage.sync()`; on
`Unknown`, reconcile the domain receipt or retry the same producer tuple. Do
not attach older ordinary workers to the flow layout; current ordinary SQLite
producer and worker ports reject it. The packed consumer verifies atomic
rollback, acknowledgement loss, replay and typed collection after restart on
local workerd. A separate packed scenario stops the host at `WaitingChildren`
and resumes both queues via a prearmed native alarm, without any further
Worker or DO requests. The harness independently reads committed SQLite rows to
verify the same job IDs and no repeated handlers. Another packed scenario uses
`SIGKILL` while an alarm invocation is still in flight: the last child's result
has committed and the parent is runnable, but the child finalization caller
has not received its acknowledgement. After automatic local restart, the
prearmed repair alarm runs `collect` without a new request or re-execution of
the committed child. Pre-commit crashes, power loss and hosted Cloudflare are
not qualified by this test.

Follow-ups after evidence of demand: capped nested flows or an app-supplied paged plan for
large workloads; flow deadlines and cancel-pending with an explicit unfinished-work
contract; durable cross-store outbox/reconciliation only if co-location is a real blocker.
Avoid arbitrary DAGs, active interruption, workflow replay, and compensation in the first
release. Do not mix these with a one-store atomicity guarantee.

References: [effect-mq flows](https://www.effect-mq.com/guide/flows),
[Cloudflare alarms](https://developers.cloudflare.com/durable-objects/api/alarms/),
[Hyperdrive transaction pooling](https://developers.cloudflare.com/hyperdrive/concepts/connection-pooling/),
[local DO SQLite qualification](../tests/qualification/do-sqlite-jobstore/README.md), and
[release qualification](release-qualification.md).
