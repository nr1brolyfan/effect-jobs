# Parent and child runs — 0.2.0

The [execution contract](execution.md#execution-and-retention) supports one
bounded fan-out and ordered join within one store and namespace. A handler
returns a plan as its final value. Use [Workflow](execution.md#effect-workflow)
for further steps. The [pre-rewrite flow proposal](https://github.com/nr1brolyfan/effect-jobs/blob/ebe1ae9956c9b8f4256440cd9fea120ab1f99871/specs/parent-child-flows.md)
is historical design material.

## Registration

Return `Job.children(childJob, { inputs, concurrency?, failure? })` from
the parent implementation. All inputs target one child contract. Provide
its input encoding services to the parent worker. Install child handlers
explicitly; they can run in different processes and queues. In Durable
Object SQLite the entire family belongs to one object.

The [plan](../src/core/Job.ts) prepares each input using the regular codec.
[Registration](../src/storage/Family.ts) rejects a child attempting to
create grandchildren, more than 1,000 inputs or more than 4,194,304 combined
input JSON and projection string code units. Invalid plans fail with
`InvalidData`. Store large artifacts externally and authorize access for
the entire result lifetime.

The fenced settlement commits the parent, every child and the release of
the parent's lease, FIFO position and concurrency together. Each child has its own ID,
zero-based position, parent ID, inherited deadline, independent attempts,
policy and history. Inputs start eligible at registration with default
priority and empty metadata. An empty plan succeeds immediately with `[]`.
Otherwise the parent enters `WaitingForChildren`. No handler stack or
worker slot is retained. The parent's handler does not run again at join.

## Allocation and join

An additional parent concurrency rule (default 10, range 1–100,000)
applies alongside each child's own limits. Claim requires a waiting parent.
Writers that need both rows lock parent before child. A terminal child and
its parent accounting commit together, including during cancellation or
recovery. `completed` counts successes, `failed` counts every other terminal
outcome. Automatic retries leave both counts unchanged.

| `failure` | Join rule |
| --- | --- |
| `wait-all` (default) | Wait for every terminal child. Any non-success fails the parent with `Children`; otherwise return ordered successes. |
| `fail-fast` | On a terminal non-success, stop remaining work, wait for active siblings to resolve and fail with `Children`. |
| `collect` | Return ordered `Job.ChildResult` values. A success has `Succeeded` and `value`; a domain rejection has `Failed` and `error`; other outcomes have `Unavailable` and `state`. |

Join checks total, positions and terminal states. The aggregate uses the
children's encoded JSON in input order. Declare the parent success schema as
`Schema.Array(childJob.success)` or, for `collect`,
`Schema.Array(Job.childResult(childJob))`. The compiler checks the decoded
and encoded element types. Before fan-out, the worker also checks the schema
structure. Additional array refinements or transformations fail the parent
with `InvalidData`; use a separate Workflow step for those. The parent
reader decodes the aggregate; an oversized aggregate (over 65,536 canonical
UTF-8 bytes) fails the parent with `InvalidData`.

## Control and selective retry

- Pausing a waiting parent blocks new child claims. Active children may
  finish; ordinary join waits for resume. Deadlines still apply.
- Cancellation preserves terminal children, cancels unleased siblings and
  requests cancellation of active siblings. A stopping parent can be
  `CancelRequested` without a lease. Settlement or recovery must account for
  the remaining children before the parent terminates. The stopping reason
  distinguishes cancellation, deadline expiry and fail-fast failure.
- `run.retry()` creates a new root and invokes its handler afresh.
  `run.retry({ children: "failed" })` requires an unsuccessful terminal
  family with failed members, saved execution settings and a live or absent
  deadline. It creates a new waiting parent and new child IDs by position,
  linking each to its predecessor. Successful children copy encoded results
  and original cleanup times without execution. Only non-successful members
  need new work. The original family is unchanged. For audited requests use
  [administrative retry](operator-contract.md).
- [Cleanup](execution.md#bounded-cleanup) treats each family as a unit.
  A copied success retained forever protects the new family too. External
  objects referenced by copied results need separate lifetime management.

See [family tests](../tests/execution/Family.test.ts) for abandoned children,
deadline enforcement, order, cancellation and retention, and the
[SQL suite](../tests/runtime/Storage.ts) for durable join and selective retry.
