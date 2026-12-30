import { isDeepStrictEqual } from "node:util"
import * as BunDb from "@effect/sql-sqlite-bun/SqliteClient"
import { sql } from "drizzle-orm"
import * as Db from "drizzle-orm/effect-sqlite-bun"
import { integer, sqliteTable } from "drizzle-orm/sqlite-core"
import { Job, Jobs } from "effect-jobs"
import * as Sqlite from "effect-jobs/sqlite"
import * as WorkflowJob from "effect-jobs/workflow"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import * as Workflow from "effect/workflow/Workflow"
import * as WorkflowEngine from "effect/workflow/WorkflowEngine"

const orders = sqliteTable("orders", { id: integer("id").primaryKey() })
const Send = Job.make("Send", { input: Schema.Int, success: Schema.String })

const idempotencyKey = ({ id }: { readonly id: number }) => String(id)

const Process = Workflow.make("Process", {
  payload: { id: Schema.Int },
  idempotencyKey,
  success: Schema.String
})

const check = (actual: unknown, expected: unknown) =>
  Effect.die(new Error(`Expected ${String(expected)}, received ${String(actual)}`)).pipe(
    Effect.when(Effect.succeed(!isDeepStrictEqual(actual, expected)))
  )

const program = Effect.gen(function* () {
  const db = yield* Db.makeWithDefaults()
  // oxlint-disable-next-line effect-jobs/no-raw-sql -- Apply the registered migration statements byte for byte.
  yield* Effect.forEach(Sqlite.migration, (statement) => db.run(sql.raw(statement)), { discard: true })
  // oxlint-disable-next-line effect-jobs/no-raw-sql -- Install the orders table with application-owned DDL.
  yield* db.run(sql`create table orders (id integer primary key)`)

  const services = Layer.mergeAll(
    Jobs.client(Send),
    Jobs.worker(Send.handle((id) => Effect.succeed(`sent:${id}`))),
    WorkflowEngine.layerMemory
  ).pipe(Layer.provideMerge(Sqlite.layer(db)))

  const registered = Process.toLayer(({ id }) =>
    WorkflowJob.execute("send", Send, id).pipe(Effect.orDie)
  ).pipe(Layer.provideMerge(services))

  const save = (id: number) =>
    db
      .insert(orders)
      .values({ id })
      .pipe(Effect.andThen(Send.submit(id, { key: "order" })), Jobs.transaction)

  yield* Effect.gen(function* () {
    const first = yield* save(1)
    yield* check((yield* Effect.flip(save(2)))._tag, "Conflict")
    yield* check(yield* db.select().from(orders), [{ id: 1 }])
    yield* check((yield* Jobs.drain()).settled, 1)
    yield* check(yield* first.await, "sent:1")

    const id = yield* Process.execute({ id: 3 }, { discard: true })

    const result = yield* Effect.suspend(() => Process.poll(id)).pipe(
      Effect.repeat({ until: Option.isSome, schedule: Schedule.spaced(10) })
    )

    yield* check(
      Option.map(result, (state) => state._tag),
      Option.some("Suspended")
    )

    yield* check((yield* Jobs.drain()).settled, 1)
    yield* check((yield* WorkflowJob.dispatch()).delivered, 1)
    yield* check(yield* Process.execute({ id: 3 }), "sent:3")
    yield* check(yield* Process.execute({ id: 3 }), "sent:3")
    yield* check((yield* Jobs.drain()).started, 0)
  }).pipe(Effect.provide(registered))
})

// oxlint-disable-next-line effect-jobs/no-run-effect -- Standalone Bun consumer entry point.
const completion = Effect.runPromise(
  program.pipe(
    Effect.provide(BunDb.layer({ filename: ":memory:", foreignKeys: true })),
    Effect.timeout("15 seconds")
  )
)

// oxlint-disable-next-line effect-jobs/no-await -- Propagate failures to the consumer process.
await completion
