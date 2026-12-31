# PostgreSQL soak

Use the repository dependencies, Node and a Docker daemon with `postgres:16.15-alpine`
already available. The runner creates and removes a disposable loopback database.

```sh
bun run test:soak
node tests/benchmarks/postgresql/Run.ts
node tests/benchmarks/postgresql/Run.ts --run --smoke
node tests/benchmarks/postgresql/Run.ts --run --duration 1800 --rate 100 --workers 3
```

Without `--run` the command only prints the plan. Smoke mode defaults to five
seconds at 20 submissions per second. The longer defaults are shown above.
Limits are 3,600 seconds, 500 submissions per second, eight workers and one
million submissions. A slow producer can fall behind the target rate. The
deadline allows 60 extra seconds to finish.

`--capacity` sets each worker's local slots (1–32, default 4). To compare
the cost of competing for the same tickets at 24 total slots, use 1 × 24,
3 × 8 and 8 × 3 with identical rates and durations. All workers share one
Store and one event loop. Use the process stress suite to test independent
stores. The release soak keeps its original 3 × 4 configuration.

Four producer lanes submit 1 KiB inputs. Workers share a pool in one Node
process. Every tenth input uses a second queue with immediate success cleanup;
every twentieth fails once with `Job.Transient`. A concurrent sweep checks
deletion while retained history grows. The runner verifies attempt numbers,
settlements, terminal counts and event retention. `peakBacklog` samples
outstanding attempts, including expected retries, on the monitor's timer. `elapsedMs`
includes drain and cleanup. These measurements describe this local workload.

Run the long workload alone. Emit a JSON record every ten seconds and a
final window on completion or interruption. Reporting must continue if the
cleanup sweep or workload pool stalls. Keep application timings, pool
pressure, process saturation and server activity in the same time window.
Use bounded labels and omit SQL text, arguments, identifiers, payloads and
error details. Only a successful exit confirms the final
database checks. `startLatencyMs` measures monotonic elapsed time from the
start of submission to entry into the first handler, including the transaction.
Retries do not contribute additional latency samples. An independent fiber
samples Node RSS and PostgreSQL sessions about every 200 ms, including
the sampling query itself. `peakActive` counts active sessions; `peakSessions`
includes idle connections. The workload pool allows 16 connections. The monitor
uses its own connection. Only this disposable benchmark enables
`pg_stat_statements`, planning statistics and I/O timing. They add overhead;
compare runs on the same host with the same instrumentation.

`slowSamples` accumulates observations of active statements older than 25 ms
at the start of each sampling query. A long statement can contribute multiple
samples. Categories use the visible SQL prefix in `pg_stat_activity`, which
PostgreSQL may truncate. They help diagnose stalls without logging SQL or
parameters. They do not measure durations or count distinct executions.

## Reading a slowdown

Save stdout as JSON Lines with `node tests/benchmarks/postgresql/Run.ts
--run --duration 60 --rate 100 --workers 3 > soak.jsonl`. The first line
describes the workload. Compare adjacent `progress` records, then `drained`
or `incomplete`. Only `verified` confirms final counts and retention.
Each interval includes a wall timestamp `at` in milliseconds and a monotonic
`window.intervalMs`. Scheduling delays can lengthen the reporting interval.

1. Compare `window.submittedPerSecond`, `settledPerSecond`, `backlogDelta`
   and `producerLag.p95Ms`. At 100 submissions/s this mix requires 105
   settlements/s. A growing producer lag means the target rate itself is
   slipping. `settled` advances on completion of a drain. Use `phases.settle`
   to see individual operations while a drain is still open.
2. Compare `window.firstStart` and `window.phases`. Each phase measures
   elapsed milliseconds including waits. `count` includes interrupted and
   failed operations (`errors`). `inFlight` and `oldestMs` include operations
   that began in earlier windows. A completed call contributes its full
   duration to the window in which it finishes. Timings overlap; avoid adding
   them. `handler` times the simulated 5 ms work. `submit` includes commit.
   `units` counts returned tickets, acquired claims, started runs, removals,
   ticks or recoveries, and one per success for other phases. `empty` counts
   successes with zero units. Frequent empty claims indicate lost races or
   ineligibility. A repeated route can succeed without changing the row.
   Top-level `localSkips` counts duplicates avoided before calling the
   Store, accumulated across completed pages including interrupted ones.
   Compare with `claim.empty` for races that reached storage.
3. Check `database.oldestUnroutedAt` and `earliestReadyAt` against `at`.
   The former points to routing lag, the latter to an available or scheduled
   routed head before other eligibility gates. Missing timestamps mean no
   matching row. Check the `claim`, `check`, `handler`, `settle`, `nextWakeUp`
   and `cleanup` percentiles to locate the delay.
4. `window.pool.peakWaiting` and `queuedSamples` track client queueing.
   `locks` and `io` count active session observations waiting on PostgreSQL
   locks and I/O. `missed` counts failed or timed out activity samples.
   `database.queries` groups server counter deltas by operation, including
   fast statements missed by sampling. Compare calls, total `planMs` and
   `execMs`, shared buffer hits and reads, temporary blocks written
   (`spilled`), I/O time and WAL bytes. Concurrent timings overlap.
   `database.history` gives approximate live/dead rows and cumulative
   sequential rows read, autovacuum and autoanalyze counts for `ej_runs`.
   `database: null` indicates an unavailable snapshot; the next delta spans
   the gap. These independent reads can straddle a window boundary.
5. Compare `window.runtime.mainCpuMs` and Linux `mainRunnableWaitMs` with
   the window length. High runnable wait means the main thread wanted CPU
   time and was waiting to be scheduled. The field is null without schedstat.
   `cpuPercent` covers all Node threads (100% per core). `loopBusyPercent`,
   `loopP99Ms` (10 ms sampling resolution), `gc`, `heapBytes` and `hostLoad1m`
   distinguish CPU work, event-loop stalls, garbage collection and host load.
   For a focused CPU profile, run a separate short diagnostic with
   `node --cpu-prof --cpu-prof-dir=.toolchain tests/benchmarks/postgresql/Run.ts
   --run --duration 30 --rate 100 --workers 3`. Keep raw profiles local:
   they include source paths. Reproduce on a quiet host before attributing
   variation to a code change.
