import { readFileSync } from "node:fs"
import { isDeepStrictEqual } from "node:util"
import { sql } from "drizzle-orm"
import { integer, pgTable } from "drizzle-orm/pg-core"
import * as Pg from "drizzle-orm/postgres/effect"
import { Job, Jobs } from "effect-jobs"
import * as Postgres from "effect-jobs/postgres"
import * as Array from "effect/Array"
import * as Console from "effect/Console"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"

const Send = Job.make("Send", { input: Schema.Int, success: Schema.String })
const orders = pgTable("orders", { id: integer("id").primaryKey() })
type Numeric<T extends number> = T
export type OrderId = Numeric<typeof orders.$inferInsert.id>

const check = (actual: unknown, expected: unknown) =>
  Effect.die(
    new Error(`Installed fixture mismatch: expected ${String(expected)}, received ${String(actual)}`)
  ).pipe(Effect.when(Effect.succeed(!isDeepStrictEqual(actual, expected))))

const main = Effect.gen(function* () {
  const url = Redacted.make(
    yield* Schema.decodeEffect(
      Schema.String.check(Schema.isPattern(/^postgres:\/\/postgres:[0-9a-f-]+@127\.0\.0\.1:\d+\/postgres$/))
    )(readFileSync(0, "utf8"))
  )

  const pool = Pg.DrizzlePostgresClient.layer({ url })
  // oxlint-disable-next-line effect-jobs/no-raw-sql -- Probe the connection before any tables exist.
  const ready = Effect.flatMap(Pg.makeWithDefaults(), (db) => db.execute(sql`select 1`))

  yield* Effect.provide(ready, pool).pipe(Effect.retry({ times: 40, schedule: Schedule.spaced(250) }))

  yield* Effect.gen(function* () {
    const db = yield* Pg.makeWithDefaults()

    yield* db.transaction((tx) =>
      Effect.gen(function* () {
        // oxlint-disable-next-line effect-jobs/no-raw-sql -- Apply the registered migration statements byte for byte.
        yield* Effect.forEach(Postgres.migration, (statement) => tx.execute(sql.raw(statement)), {
          discard: true
        })

        // oxlint-disable-next-line effect-jobs/no-raw-sql -- Install the orders table with application-owned DDL.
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
      yield* check(yield* Effect.flip(abort), business)

      const run = yield* Jobs.transaction(create(2))
      const duplicate = yield* Jobs.transaction(Send.submit(2, { key: "order" }))
      yield* check(duplicate.id, run.id)
      yield* check((yield* Effect.flip(Jobs.transaction(create(3))))._tag, conflict)
      yield* check(yield* db.select().from(orders), [{ id: 2 }])
      yield* check((yield* Jobs.drain()).started, 1)
      yield* check(yield* run.await, "sent:2")

      yield* check(
        Array.map(yield* Stream.runCollect(run.events), (event) => event.state),
        ["Queued", "Running", "Succeeded"]
      )
    }).pipe(Effect.provide(layer))
  }).pipe(Effect.provide(pool))

  yield* Console.log("PASS")
})

// oxlint-disable-next-line effect-jobs/no-run-effect -- Standalone process entry point.
const completion = Effect.runPromise(main)

// oxlint-disable-next-line effect-jobs/no-await -- Wait for scoped finalizers and propagate process failure.
await completion
