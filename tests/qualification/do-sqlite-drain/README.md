# Local DO SQLite worker drain qualification

Run from the repository root with Node 24.15.0, npm 11.12.1 and Bun 1.4.2.

```sh
bun install --frozen-lockfile --ignore-scripts
npm ci --prefix tests/qualification/do-sqlite-atomicity --ignore-scripts --no-audit --no-fund
tests/qualification/do-sqlite-atomicity/node_modules/.bin/tsc -p tests/qualification/do-sqlite-drain/tsconfig.json
node --test --test-force-exit --test-timeout=30000 tests/qualification/do-sqlite-drain/Qualification.ts
```

The runner uses the atomicity fixture's lockfile and checks Effect 4.1.3,
Alchemy and its Cloudflare module 2.0.0-beta.85, esbuild 0.28.2, Miniflare
5.20261006.1-alpha and the actual workerd 1.20261006.1 executable. It logs the
lockfile, bundle and executable hashes. The runtime uses compatibility date
2026-10-01, native SQLite and one application-selected named Durable Object.

The application inserts a synthetic invoice job through the source
`JobProducer.enqueueInTransaction`, using the standard codec and shared SQLite
adapter in a native transaction. The fixture targets one successful
insertion. The existing atomicity and JobStore suites qualify their respective
persistence boundaries. A separate request acquires and releases the actual
`JobWorker.layer` using `JobApi`, `JobGroup.handlers` and `JobStorage.layer`.
Readbacks after enqueue and after assembly require an untouched pending job,
zero handler entries and zero deliveries.

One further request explicitly calls source `JobWorker.drain` with concurrency
one, `maxJobs: 1`, `recoveryLimit: 1` and a two-second Effect deadline. The
worker uses the accepted SQLite port and its shared 250 ms response budget.
The request owns the Layer scope. The handler installation counts acquisition
and release, and the host awaits each request and runtime lifecycle operation
with a five-second deadline. There is no polling, alarm or startup drain.

An independent request observes the handler's decoded payload and metadata in
the object's memory, the application's invoice delivery row and the job's
fenced Complete transition. It checks `finalizedAttempts === 1` and the
fixture receipt for the original Active attempt. The same named object is then
reopened after Miniflare disposal using the same explicit
`resourcePersistencePath`. The fixture compares every returned field of the job and delivery rows,
including the serialized receipt. The object epoch must change and its
drain, scope and handler activity must stay at zero during the reopened read.
The runner disposes workerd and removes its temporary persistence directory
in cleanup.

## Negative controls

Run the same Node test in two disposable worktrees at the qualified commit.
Install the pinned dependencies in each copy using the commands above.
Apply just one substitution to each worktree. Both mutations preserve the
appearance of a successful drain so the independent evidence must reject them.

| File | Replace | With | Required failure |
| --- | --- | --- | --- |
| `src/internal/worker/Execution.ts` | `Effect.suspend(() => handler.execute(copied, context)).pipe(` | `Effect.void.pipe(` | Handler entry check fails, durable finalization check passes |
| `src/internal/do-sqlite/Store.ts` | `return yield* write(sql, before, after, receipt, ownershipLost)` in `finalize` | `return` | Handler entry and delivery checks pass, then `expected persisted Completed state` fails |

A successful application write is separate from finalization. The qualified
path shows one observed invocation and local persistence across a graceful
restart. It establishes neither exactly-once execution, atomicity between an
arbitrary handler effect and finalize, nor hosted or process-crash durability.
The schema and latest-receipt representation are internal. A public format and
retention policy remain open.

## Same-object flow publication

The same qualification runner tests a separate named object with an isolated
flow layout. Domain write, root job, payload and flow phase commit or roll back
together; a replay preserves the same root ID and a caught join-policy conflict
still rolls back the transaction. Publication writes the bounded child plan and
parks the parent without a lease or attempt increment. An empty plan instead
makes `Collect` runnable.

A SQLite trigger fails the second membership insert. Raw reads verify that no
children, payloads or memberships survive that rollback. An identical command
then commits; the test discards the acknowledgement after native `storage.sync()`
and checks that only the matching command reconciles as applied. The durable
rows are unchanged after reopening.

## Same-object child settlement

The first completion persists its result without waking the parent. A trigger
then fails the final phase update, after the last child and edge have been
written. Independent reads require all three changes to roll back. With the
trigger removed, dropping the acknowledgement after native `storage.sync()`
reconciles only for the exact result payload and semantic projection. The
committed child results and runnable parent survive reopening the same object.

Separate cases check both join policies after a failure, a nonterminal retry,
and terminal lease recovery as the last settlement.

## Bounded flow worker and Collect

The worker probe runs the actual `JobFlow.handlers` through explicit parent and
child drains. It leaves the untouched `WaitingChildren` root unclaimed, stops
workerd after the last child commits, and reopens the same object. The next
parent drain reads two one-entry pages in plan order. A transformed schema
stores strings but gives `collect` numbers. The persisted call log detects
repeated fan-out or child execution and a final idle drain changes nothing.
A separate probe checks that `allSettled` yields a typed success and a failure
with its bounded code. This qualifies the internal source worker with explicit
drains, not hosted Cloudflare.

## Readiness and bounded cleanup

The internal worker requires the bundled DDL (including partial indexes and
foreign keys) and active SQLite constraints. The check is read-only. Missing or
replaced indexes and disabled constraints fail closed; app-owned tables and
references to jobs remain supported. Triggers on library-owned tables are not
part of the supported layout.

Cleanup is explicit. SQLite indexes the candidate expiry from the stored policy,
then the lifecycle codec checks eligibility before deletion. The root limit
bounds candidates handed to the lifecycle check; the membership budget bounds
cascading deletions across all selected roots. Removing a root and its payload
does not delete children. A separate bounded operation deletes detached children
only under their own retention. Tests verify domain foreign-key holds on roots
and detached children, full rollback if a later root in a batch is held, and
that committed deletes survive reopening. The workerd qualification does not
cover hosted Cloudflare.

## Installed experimental SQLite flow entrypoint

Build and pack once into a new artifact directory, then pass the immutable
archive to the consumer probe:

```sh
bun run build
EFFECT_JOBS_ARTIFACT_DIRECTORY="$artifact_dir" node scripts/pack-release.ts
node tests/qualification/do-sqlite-atomicity/Packed.ts flow "$artifact_dir"/effect-jobs-*.tgz
```

The probe installs the archive in a fresh consumer and checks strict
TypeScript against the public entrypoints. Its workerd bundle contains no
repository source. It explicitly applies `DurableObjectSqliteFlow.ddl`, then
verifies a rolled back domain receipt, an unknown acknowledgement after native
sync, replay of the same root ID, and typed `collect` after reopening the
object. An ordinary SQLite worker refuses this layout.

A second packed probe exercises an application-owned native alarm. It starts
with one enqueue, then stops workerd once the first alarm has committed
`WaitingChildren` with the child still pending. The replacement host reopens the
same object and the prearmed repair alarm drains the child and parent queues.
After enqueue, the harness observes only committed rows through a read-only
connection to the local SQLite file; it never sends traffic or manually delivers
an alarm. The call log requires one fan-out, one child handler and one typed
`collect`. This restart is between completed invocations and uses a short test
cadence.

A third packed probe tests a different boundary. It prearms a repair alarm,
commits the last child's result, and holds the acknowledgement after native
`storage.sync()` returns. A read-only SQLite snapshot requires the child to be
`Completed` and the parent to be `Pending` in `Collect` before the harness
sends `SIGKILL` to its own workerd child process. Miniflare restarts workerd on
the same storage. Without another request, the prearmed alarm completes the
parent and the call log gains only `collect`. This is a local process-death test
after a durable child commit, not a pre-commit crash, machine power-loss or
hosted Cloudflare qualification.
