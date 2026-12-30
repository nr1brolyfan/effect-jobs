# Retry, lease loss and deadlines — alpha.7

The [execution contract](execution.md#execution-and-retention) separates
handler decisions from ownership recovery. For old rows use the
[alpha.6 retry policy](https://github.com/nr1brolyfan/effect-jobs/blob/ebe1ae9956c9b8f4256440cd9fea120ab1f99871/specs/retry-policy.md)
with the matching worker. Never translate stored counters in place.

## Failure classification

Configure `retry` on `job.handle(implementation, options)`. Map expected
business failures to the declared error schema and known temporary provider
failures to `new Job.Transient({ retryAfter })`. Keep provider responses
private. An uncertain external outcome needs business reconciliation before
repetition can be safe.

| Handler outcome | Default disposition |
| --- | --- |
| Success | Encode the result and settle `Succeeded`, or register a [children plan](parent-child-flows.md). |
| Declared domain failure | Encode the error and settle `Failed` with `Domain`. An explicit retry policy enables domain retries. |
| `Job.Transient` | Use the resolved numeric schedule. Exhaustion produces `Failed` with `Attempts`. |
| Timeout | `Failed` with `Timeout`; default attempt timeout is five minutes. |
| Invalid input or result | `Failed` with `InvalidData` on the invalid artifact path. |
| Defect or composite handler failure without interruption | `Defected`. No raw cause is persisted. |
| Interruption | Leave an unsettled claim for recovery. Acknowledged control requests follow [control rules](operator-contract.md). |

Storage and lease failures have separate error paths. A stopped observer
or an unknown commit supplies no evidence that the external operation
failed. See [handler classification](../src/core/Job.ts) and
[attempt execution](../src/core/Executor.ts).

## Policy and arithmetic

The [builders](../src/core/Retry.ts) describe policies. Worker installation
validates their [settings](../src/core/Policy.ts). `attempts` is an integer
from 1 through 100 including the initial failure. Delays use whole
milliseconds, zero allowed. `maxDelay` must be positive. The default
transient schedule is three attempts, one second initial delay, factor two,
one minute cap and jitter enabled.

- `Retry.none` permits one attempt. `Retry.immediate({ attempts })` uses
  zero delay. Both still require a new durable claim for any further work.
- `Retry.fixed({ attempts, delay })` uses factor one and accepts optional
  `maxDelay` and `jitter`.
  `Retry.exponential` accepts the same options plus a finite `factor >= 1`
  (default two). Explicit builders default to no jitter and the maximum
  [timestamp](../src/core/Time.ts) as cap.
- `Retry.while(predicate)` composes domain predicates by conjunction.
  `Retry.make(decide, { attempts })` returns a custom domain policy; omitting
  the options sets 100 attempts. The callback receives `error`, `attempt`,
  `firstAttemptAt`, `lastAttemptAt` and `elapsed` in the sense below. Return
  `Retry.stop` or `Retry.after(duration)`. Keep these functions pure.
  Transient failures bypass domain predicates and callbacks, using the
  policy's numeric settings. For `Retry.make`, transients use the default
  exponential schedule with jitter. The attempt counter is shared across
  failure kinds: a transient stops at the smaller of three attempts and
  the configured budget. The resolved limits are stored with the run.

For decision number `n = retries + 1`, stop at `n >= attempts` before
evaluating user code. Otherwise apply predicates and any custom decision.
For a numeric backoff, compute:

```text
base = floor(min(delay × factor^(n - 1), maxDelay))
low  = ceil(0.8 × base)
high = min(maxDelay, floor(1.2 × base))
```

Zero delay stays zero. With jitter sample an integer uniformly from `low`
through `high` inclusive; otherwise use `base`. A transient `retryAfter`
sets a lower bound **after** jitter and capping, even for an immediate
policy. A custom `After` supplies its delay directly.

`firstAttemptAt` and `lastAttemptAt` are claim timestamps from
`Clock.currentTimeMillis`. `elapsed` adds the nonnegative difference between
them to the local handler duration measured with `Clock.monotonicTimeNanos`.
The [settlement transaction](../src/storage/Settlement.ts) adds the selected
delay to the worker's wall clock after locking the run, increments
`retries`, releases concurrency and records the reason and availability.
Clock skew or jumps can shorten or lengthen the actual wait, even with `retryAfter`.
Overflow fails with `InvalidData`. A scheduled time at or past the deadline
cannot be claimed; deadline recovery can expire it before that time.
Resuming a worker never resamples an already persisted retry.

## Independent counters and races

`Job.Current.attempt` counts successful claims. `retries` counts scheduled
handler retries. `recoveries` counts lost leases processed against a separate
budget. For example, after a crash on claim 1, claim 2 can still make
decision 1. If that schedules a retry, claim 3 makes decision 2.

The default lease is one minute. Heartbeat defaults to one third of the
lease rounded down, must be positive and strictly shorter than the lease.
Starting the handler requires a fresh check for an unexpired lease. A
heartbeat can extend a running claim even at or after `leaseUntil` and
never shortens it. At `leaseUntil <= now` recovery can race with renewal,
progress and settlement. Recovery rechecks under lock. If it commits, the
old attempt loses write authority even before another worker claims the run.

At settlement or recovery, cancellation takes precedence over expiry, and
an elapsed deadline ends ordinary work as `Expired`. Otherwise lease recovery
increments `recoveries`: exceeding `recoveryAttempts` (0–100,
default 3) fails with `Recovery`. Within budget the run becomes eligible
again or pauses on request. `Retry.none` leaves this mechanism enabled.
Repeated starts still consume rate allowance.

Routing snapshots the schedule and recovery budget. For a saved custom
schedule a configuration mismatch fails before claim with
`Invalid` (`worker.retryVersion`). Equal options cannot identify different
closures. Assign a new job version when predicates or decisions change, and
keep compatible handlers until all old work drains. See
[clock tests](../tests/execution/Clock.test.ts) and
[ownership tests](../tests/execution/Ownership.test.ts).
