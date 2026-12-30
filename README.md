# effect-jobs

Durable background jobs for [Effect](https://effect.website/). Save an article
and submit work in one database transaction. A worker can pick it up after
commit, even if the request process has stopped.

**Upgrading from alpha.6?** Version `0.2.0` changes the API and requires
separate tables. Drain old jobs with their original worker. See
[cutover and recovery](./specs/execution.md#cutover-and-recovery) before
switching producers or changing clock semantics.

Within `0.2.x`, patch releases preserve the public API and execution
contract. Before `1.0`, breaking changes require a new minor version and
migration instructions. Published SQL migrations stay byte-for-byte unchanged.

## Run a job locally

Install `effect@4.2.2` and `effect-jobs@0.2.0`. To try an unpublished
build, run `bun add --exact effect@4.2.2 /path/to/effect-jobs-0.2.0.tgz`
in a fresh project using the local package archive. Save these three files
together and run `bun demo.ts`. No database is required.

**`article.ts`** — Share this contract between the producer and the worker.
The schemas determine the input to `submit` and the result of `run.await`.

```ts
import * as Schema from "effect/Schema"
import { Job } from "effect-jobs"

export const CountWords = Job.make("article.count-words", {
  version: 1,
  input: Schema.Struct({ id: Schema.String, text: Schema.String }),
  success: Schema.Int
})
```

**`worker.ts`** — Install the handler on the consumer. This one counts
whitespace-separated words and allows four concurrent runs.

```ts
import * as Effect from "effect/Effect"
import { Jobs } from "effect-jobs"
import { CountWords } from "./article.ts"

export const worker = Jobs.worker(
  CountWords.handle(
    (draft) => Effect.succeed(draft.text.match(/\S+/gu)?.length ?? 0),
    { concurrency: 4 }
  )
)
```

**`demo.ts`** — Give the client and worker the same in-memory store.
`submit` returns a handle. `drain` runs one bounded pass. `await` reads the
decoded result.

```ts
import * as Console from "effect/Console"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { Jobs } from "effect-jobs"
import * as TestJobs from "effect-jobs/testing"
import { CountWords } from "./article.ts"
import { worker } from "./worker.ts"

const services = Layer.merge(Jobs.client(CountWords), worker).pipe(
  Layer.provide(TestJobs.layer)
)

const demo = Effect.gen(function* () {
  const run = yield* CountWords.submit(
    { id: "draft-42", text: "One small step" },
    { key: "draft-42" }
  )
  yield* Jobs.drain({ limit: 1 })
  yield* Console.log(yield* run.await) // 3
})

await Effect.runPromise(demo.pipe(Effect.provide(services)))
```

The test store lasts for the life of the layer. With persistent storage,
save `run.id` and use `CountWords.run(id)` to read status, progress, events
or the result later. For continuous polling, run `Jobs.run` with the worker
layer in a supervised fiber. Imports and layer construction never start polling.

## Commit the draft and job together

Use the [pinned Drizzle RC7 preview](https://pkg.pr.new/drizzle-team/drizzle-orm/drizzle-orm@2d5cc5bb70c47cbba6ce7c9f1a04503073b91caf)
(`0.0.0-preview-2d5cc5b`). The application migrator applies the adapter's
ordered `migration` statements once and creates the domain tables. The
runtime never runs DDL.

**`drafts.ts`** — Treat each draft ID as an immutable revision. Use the same
Effect Drizzle database for the insert and the SQLite store.

```ts
import { sqliteTable, text } from "drizzle-orm/sqlite-core"
import * as Effect from "effect/Effect"
import { type Job, Jobs } from "effect-jobs"
import * as Sqlite from "effect-jobs/sqlite"
import { CountWords } from "./article.ts"

export const drafts = sqliteTable("drafts", {
  id: text("id").primaryKey(),
  text: text("text").notNull()
})

export const save = (db: Sqlite.Database, draft: Job.Input<typeof CountWords>) =>
  Effect.gen(function* () {
    yield* db.insert(drafts).values(draft)
    const run = yield* CountWords.submit(draft, { key: draft.id })
    if (run.submission === "Existing") {
      return yield* new Jobs.Conflict({ reason: "key" })
    }
    return run
  }).pipe(
    Jobs.transaction({ verify: (run) => run.exists }),
    Effect.map((run) => run.id)
  )
```

**`sqlite.ts`** — Run `bun sqlite.ts` with `@effect/sql-sqlite-bun@4.2.2`
and Drizzle installed. This example migrates a fresh, disposable database
and prints `3`. Use a file for persistence across restarts.

```ts
import * as Client from "@effect/sql-sqlite-bun/SqliteClient"
import { sql } from "drizzle-orm"
import * as Db from "drizzle-orm/effect-sqlite-bun"
import * as Console from "effect/Console"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { Jobs } from "effect-jobs"
import * as Sqlite from "effect-jobs/sqlite"
import { CountWords } from "./article.ts"
import { save } from "./drafts.ts"
import { worker } from "./worker.ts"

const program = Effect.gen(function* () {
  const db = yield* Db.makeWithDefaults()
  yield* db.transaction((tx) =>
    Effect.gen(function* () {
      for (const statement of Sqlite.migration) {
        yield* tx.run(sql.raw(statement))
      }
      yield* tx.run(sql`create table drafts (id text primary key, text text not null)`)
    })
  )

  const services = Layer.merge(Jobs.client(CountWords), worker).pipe(
    Layer.provide(Sqlite.layer(db))
  )
  yield* Effect.gen(function* () {
    const id = yield* save(db, { id: "draft-42", text: "One small step" })
    yield* Jobs.drain()
    yield* Console.log(yield* CountWords.run(id).await)
  }).pipe(Effect.provide(services))
})

await Effect.runPromise(program.pipe(Effect.provide(Client.layer({ filename: ":memory:" }))))
```

SQL clients default to joined submission. Use `.pipe(Jobs.transaction)`
for ordinary writes, including inside an outer `db.transaction`. A failed
submission marks its boundary for rollback.

The optional `verify` form must own the outermost transaction. If the
commit reply is lost, `save` checks for the run it just inserted. An
`Existing` run could predate this transaction, so this example rejects it.
Only `true` recovers the original result. A normal commit skips the check.
Keep the evidence through the [reconciliation window](./specs/execution.md#verifying-an-uncertain-commit).
Wait for the outermost commit before publishing the ID or waking a worker. For an
independent submission outside a transaction, explicitly select
`Jobs.client(CountWords, { mode: "standalone" })`.

**`postgres.ts`** — For PostgreSQL, apply `Postgres.migration` and use
PostgreSQL table declarations for domain writes. Provide the Drizzle
PostgreSQL client to this polling process.

```ts
import * as Pg from "drizzle-orm/postgres/effect"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { Jobs } from "effect-jobs"
import * as Postgres from "effect-jobs/postgres"
import { worker } from "./worker.ts"

export const poll = Effect.gen(function* () {
  const db = yield* Pg.makeWithDefaults()
  return yield* Jobs.run.pipe(Effect.provide(worker.pipe(Layer.provide(Postgres.layer(db)))))
})
```

## Cloudflare with Alchemy

**`object.ts`** — Call `initialize` in the instance scope of an Alchemy
Durable Object after migration. Pass the Drizzle `effect-sqlite-do` database
built with the full `state.raw.storage`. Use `alchemy` and
`@alchemy.run/cloudflare` at `2.0.0-beta.88`.

```ts
import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { Jobs } from "effect-jobs"
import * as AlchemyJobs from "effect-jobs/alchemy"
import type * as Sqlite from "effect-jobs/sqlite"
import { CountWords } from "./article.ts"
import { save } from "./drafts.ts"
import { worker } from "./worker.ts"

export const initialize = (db: Sqlite.Database) =>
  Effect.gen(function* () {
    const jobs = yield* AlchemyJobs.durableObject(db, worker, { limit: 5 })
    const client = Jobs.client(CountWords).pipe(Layer.provide(jobs.layer))
    return {
      create: (id: string, text: string) =>
        save(db, { id, text }).pipe(Effect.provide(client))
    }
  }).pipe(Effect.provide(Cloudflare.DurableObjectCallbacks))
```

The draft, job and wake request commit inside one object. Keep all producers
on that store and share one callback layer across the object. Leave the
[alarm to Alchemy](./specs/execution.md#alchemy-and-sqlite-durable-objects).
For remote PostgreSQL, use
[the Alchemy coordinator](./specs/execution.md#alchemy-and-remote-databases):
arm repair before accepting writes, then wake after commit. A missed wake
can delay execution until the next sweep.

## Resume an Effect Workflow

**`review.ts`** — Register `review` with your workflow engine and jobs
client. The workflow suspends while the job runs. A separate dispatcher
delivers the result to the same engine.

```ts
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import * as Workflow from "effect/workflow/Workflow"
import * as WorkflowJob from "effect-jobs/workflow"
import { CountWords } from "./article.ts"

export const Review = Workflow.make("Review", {
  payload: { id: Schema.String, text: Schema.String },
  idempotencyKey: (draft) => draft.id,
  success: Schema.Int,
  error: Schema.String
})

export const review = Review.toLayer((draft) =>
  WorkflowJob.execute("count", CountWords, draft).pipe(
    Effect.mapError((error) => error._tag)
  )
)

export const deliver = WorkflowJob.dispatch({ limit: 50 })
```

Run `deliver` repeatedly with `Jobs.Store` and the workflow engine. Pass
`after: report.next` to subsequent `dispatch` calls until `next` is null,
then restart the sweep. Monitor `failed`. Delivery is at least once. Keep
step names stable and unique within an execution. See
[workflow replay and reconciliation](./specs/execution.md#effect-workflow).

## Operating limits

- **Deduplication:** A key belongs to one namespace, job name and version.
  Matching input returns the first run; changed input fails with `Conflict`.
  [Cleanup](./specs/execution.md#bounded-cleanup) can end this guarantee.
  Use durable references for large inputs and results.
- **Clocks:** All adapters use the invoking Effect's `Clock.currentTimeMillis`.
  [Synchronize participating hosts](./specs/execution.md#clocks). Clock skew
  and jumps can advance or delay work, recovery, deadlines and cleanup.
- **Recovery:** Lease expiry permits recovery. The current attempt can still
  renew, report progress or settle until a committed transition ends its claim.
  Recovery can lead to another invocation. Make external effects idempotent.
  `Job.Current` supplies the run ID, attempt, progress
  reporting and cancellation check. [Retries and child jobs](./specs/execution.md#execution-and-retention)
  have separate limits. Automatic retries preserve the ID; manual retries
  create a linked run.
- **Operations:** Authorize access to the whole namespace before providing
  `Jobs.Admin.layer`. Preserve request keys and reconcile uncertain changes
  with [operator receipts](./specs/execution.md#administrative-authority-and-replay).
  See the [CLI guide](./docs/cli.md) and [observability guide](./docs/observability.md).
