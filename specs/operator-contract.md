# Administrative operations — alpha.7

Follow [administrative authority and replay](execution.md#administrative-authority-and-replay).
Use the [alpha.6 operator contract](https://github.com/nr1brolyfan/effect-jobs/blob/ebe1ae9956c9b8f4256440cd9fea120ab1f99871/specs/operator-contract.md)
for outstanding requests against old storage.

## Admission

Provide `Jobs.Admin.layer` over the intended store only after authenticating
and authorizing access to the entire namespace. Recheck on every request,
including history, replay and repair. Keep tenant selection, approval,
provider reconciliation and any stronger business preconditions in the
application. A catalog, queue filter, ID or actor string grants no authority.

Use `yield* Jobs.Admin` for the [service](../src/core/Admin.ts).
Every manual mutation takes an audit record: stable request `key`, opaque
`actor` reference and non-sensitive `reason`. Each must be trimmed, 1–256
string code units, with no control characters or unpaired surrogates.
Include the observed `revision` for run decisions. It fences event-producing
changes under lock; lease renewals and eligibility updates can still occur.
Typed run and trigger handles provide programmatic control without receipts.

## Command effects

| Method | Effect |
| --- | --- |
| `pause(queue, audit)` / `resume(queue, audit)` | Block or enable new claims on the queue. Existing leases, deadlines and trigger production continue. `isPaused(queue)` reads the flag. |
| `pauseTrigger`, `resumeTrigger`, `removeTrigger` | Control future occurrences by ID. Existing runs remain. Removing a static definition allows recreation on installation. |
| `pauseRun(id, change)` | Pause waiting work. Running work becomes `PauseRequested`; an in-flight result may still finish. Repeating a pause on paused or requested work is safe. |
| `resumeRun(id, change)` | Withdraw a pause request or restore paused work, preserving availability and dependencies. A completed paused family can join on resume. |
| `cancel(id, change)` | Cancel work without a lease or request active cancellation. Repeating on terminal or already requested work returns its state. External effects may already have occurred. |
| `reschedule(id, schedule, change)` | Set exactly one `at` or `delay` on queued, scheduled, retrying or paused non-family work. Zero delay is valid. Respect the exclusive deadline. Paused work stays paused. |
| `retry(id, options)` | Create a successor for a terminal non-success with no elapsed deadline. `children: "failed"` selects [family replay](parent-child-flows.md#control-and-selective-retry). |

Ordinary manual retry copies the input, contract, priority, metadata and
deadline, links `previousId` and starts with fresh counters and routing.
It carries no submission key, parent membership, trigger or workflow signal.
The source remains terminal. Distinct request keys can create distinct
successors. Reconcile external effects before issuing another command.

## Receipts and uncertainty

1. [Preparation](../src/core/Operation.ts) validates the request and
   normalizes times to milliseconds. Invalid admission creates no receipt.
2. The [store](../src/storage/Operations.ts) reserves one key per namespace.
   An equal normalized request replays the original outcome, even after
   cleanup. A different request under the same key fails with
   `Conflict` (`key`). Relative delays are part of the original request;
   replay never computes a new schedule.
3. `Applied` records the resulting run status, including a successor ID
   for retry, or null for queue and trigger operations. Confirmed savepoint
   rollback allows `NotFound`, `RevisionConflict`, `StateConflict` or
   `InvalidSchedule` to be recorded. The API surfaces these refusals as
   typed errors. An enclosing transaction can still roll back the receipt.
4. On interruption or uncertain commit, inspect `admin.receipt(key)` from
   a fresh session. Check the original request and outcome. Absence alone
   cannot establish rollback. Keep the same key and request throughout
   reconciliation. Archive or delete evidence only under a separate audit
   policy after the replay window closes.

## Reads and CLI

`inspect(id)` returns current status. `runs(filter?)` accepts ID, job
reference, queue, status, parent ID and trigger ID. `history(target?)`
returns receipts, optionally matching a run ID, queue name or trigger ID.
Both stream insertion-ordered pages of 100 without snapshot isolation.
Use [events](postgresql-attempt-history.md) for individual run transitions,
[diagnostics](execution.md#queue-diagnostics) for backlog and coverage, and
[cleanup](execution.md#bounded-cleanup) for authorized maintenance.

`effect-jobs/cli` exports `make(authorize)`, an embeddable Effect CLI
command. Resolve `admin`, authenticated `actor` and optional `supported`
contracts afresh for each data operation. Mutations require `--key` and
`--reason`; run mutations also require `--revision`. Reads with `--limit`
default to 20 and accept 1–100. Protect command arguments and JSON output.
The [CLI](../src/Cli.ts) omits actor and reason from receipt output.
See [CLI tests](../tests/execution/Cli.test.ts), the
[shared administrative scenarios](../tests/execution/Administration.ts)
and [PostgreSQL commit-loss coverage](../tests/runtime/Postgres.runtime.ts).
