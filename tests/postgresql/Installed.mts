import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { sql } from "drizzle-orm"
import { integer, pgTable } from "drizzle-orm/pg-core"
import * as Pg from "drizzle-orm/postgres/effect"
import { Effect, Layer, Redacted, Schedule, Schema, Stream } from "effect"
import { Job, Jobs } from "effect-jobs"
import * as Postgres from "effect-jobs/postgres"

const url = Redacted.make(
  Schema.decodeSync(
    Schema.String.check(Schema.isPattern(/^postgres:\/\/postgres:[0-9a-f-]+@127\.0\.0\.1:\d+\/postgres$/))
  )(readFileSync(0, "utf8"))
)

const pool = Pg.DrizzlePostgresClient.layer({ url })
const Send = Job.make("Send", { input: Schema.Int, success: Schema.String })
const orders = pgTable("orders", { id: integer("id").primaryKey() })
type Numeric<T extends number> = T
export type OrderId = Numeric<typeof orders.$inferInsert.id>
const ready = Effect.flatMap(Pg.makeWithDefaults(), (db) => db.execute(sql`select 1`))

await Effect.runPromise(
  Effect.provide(ready, pool).pipe(Effect.retry({ times: 40, schedule: Schedule.spaced(250) }))
)

await Effect.runPromise(
  Effect.gen(function* () {
    const db = yield* Pg.makeWithDefaults()

    yield* db.transaction((tx) =>
      Effect.gen(function* () {
        for (const statement of Postgres.migration) {
          yield* tx.execute(sql.raw(statement))
        }

        yield* tx.execute(sql`create table orders (id integer primary key)`)
      })
    )

    const handler = Send.handle((id) => Effect.succeed(`sent:${id}`))
    const layer = Layer.merge(Jobs.client(Send), Jobs.worker(handler)).pipe(Layer.provide(Postgres.layer(db)))

    const create = (id: number) =>
      db
        .insert(orders)
        .values({ id })
        .pipe(Effect.andThen(Send.submit(id, { key: "order" })))

    // Keep Drizzle's insert type and the business failure channel in the installed graph.
    const abort = Jobs.transaction(create(1).pipe(Effect.andThen(Effect.fail("abort" as const))))
    type Failure = Effect.Error<typeof abort>
    const business: Extract<Failure, "abort"> = "abort"
    const conflict: Extract<Failure, Jobs.Conflict>["_tag"] = "Conflict"

    yield* Effect.gen(function* () {
      assert.equal(yield* Effect.flip(abort), business)

      const run = yield* Jobs.transaction(create(2))
      const duplicate = yield* Jobs.transaction(Send.submit(2, { key: "order" }))
      assert.equal(duplicate.id, run.id)
      assert.equal((yield* Effect.flip(Jobs.transaction(create(3))))._tag, conflict)
      assert.deepEqual(yield* db.select().from(orders), [{ id: 2 }])
      assert.equal((yield* Jobs.drain()).started, 1)
      assert.equal(yield* run.await, "sent:2")

      assert.deepEqual(
        (yield* Stream.runCollect(run.events)).map((event) => event.state),
        ["Queued", "Running", "Succeeded"]
      )
    }).pipe(Effect.provide(layer))
  }).pipe(Effect.provide(pool))
)

console.log("PASS")
