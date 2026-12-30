# Run events and attempt history — 0.2.0

History is part of the [execution protocol](execution.md) across stores.
PostgreSQL installs `ej_events` with the [application migration](postgresql-jobs.md).
For the earlier opt-in relation and its retention rules use the
[pre-rewrite attempt history contract](https://github.com/nr1brolyfan/effect-jobs/blob/ebe1ae9956c9b8f4256440cd9fea120ab1f99871/specs/postgresql-attempt-history.md).

## How to read an attempt

The [event schema](../src/core/Model.ts) identifies a run by ID, name and
version. Within that run, `cursor` equals the resulting `revision`. Ordering
comes from the cursor. Event timestamps (`at`) can repeat or move backward
with clock skew or jumps.
Each event includes the resulting `state`, claim count `attempt`, `availableAt`,
failure classification and progress. Retry decisions also carry `retry`.

| Action | Interpretation |
| --- | --- |
| `Submitted`, `Retried` | Revision 1, attempt 0. `Retried` starts a new manual successor; read `previousId` from status. |
| `Claimed` | A new attempt acquired a lease. The process could disappear before invoking the handler. |
| `Progress` | A fenced observation from that attempt. Multiple updates may occur. |
| `Settled` | Inspect state and failure. A scheduled retry carries `Domain` or `Transient`. Invalid input can fail during routing without a claim. |
| `Recovered`, `Expired` | Recovery processed lease loss or deadline expiry. Inspect the resulting state for cancellation, pause or exhausted recovery. |
| `Paused`, `Resumed`, `Cancelled`, `Rescheduled` | Control transition. A request can still leave an active lease. |
| `Children`, `Joined` | Family registration, accounting or completion. A copied success can have `Joined` without any handler attempt. |

[Transitions](../src/storage/Records.ts) append the event in the same commit
as the revision change. Duplicate submissions, lease renewal, successful
routing, throttling and workflow pin release do not advance the cursor.
There is no event for every failed SQL statement or provider request. A
missing settlement cannot determine whether a provider acted.

## Consumption and retention

- `run.events` starts at cursor zero. `run.eventsAfter(cursor)` resumes
  strictly after a saved cursor, polls for new events and ends at termination.
  Persist the last processed cursor per run. Make downstream processing
  idempotent on namespace, run ID and cursor.
- `admin.events(id, after?)` captures an upper revision on subscription.
  Use it for finite inspection. Both readers validate identity and contiguous
  cursors and fetch pages of up to 100. A cursor beyond the current revision
  is invalid. Reads across pages have no shared snapshot.
- Cleanup removes events with their run. Retain the family or archive needed
  evidence before expiry. [Operator receipts](operator-contract.md) survive
  separately. Event bodies exclude input, results, provider errors, metadata,
  worker identity and tokens. Restrict access to identifiers and progress.

See the [live reader](../src/core/Handle.ts), [administrative reader](../src/core/Admin.ts),
[telemetry tests](../tests/execution/Telemetry.test.ts) and
[SQL storage tests](../tests/runtime/Storage.ts).
