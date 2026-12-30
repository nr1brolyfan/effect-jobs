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

Four producer lanes submit 1 KiB inputs. Workers share a pool in one Node
process. Every tenth input uses a second queue with immediate success cleanup;
every twentieth fails once with `Job.Transient`. A concurrent sweep checks
deletion while retained history grows. The runner verifies attempt numbers,
settlements, terminal counts and event retention. `peakBacklog` samples
outstanding attempts, including expected retries, at each sweep. `elapsedMs`
includes drain and cleanup. These measurements describe this local workload.

Run the long workload alone. Progress reports every 30 seconds and a failure
snapshot preserve partial counts. Only a successful exit confirms the final
database checks. `startLatencyMs` measures monotonic elapsed time from the
start of submission to entry into the first handler, including the transaction.
Retries do not contribute additional latency samples. Each cleanup sweep
samples Node RSS and PostgreSQL sessions in the disposable database, including
the sampling query itself. `peakActive` counts active sessions; `peakSessions`
includes idle connections. The shared pool allows 16 connections.

`slowSamples` accumulates observations of active statements older than 25 ms
at the start of each sampling query. A long statement can contribute multiple
samples. Categories use the visible SQL prefix in `pg_stat_activity`, which
PostgreSQL may truncate. They help diagnose stalls without logging SQL or
parameters. They do not measure durations or count distinct executions.
