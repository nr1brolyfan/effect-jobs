import assert from "node:assert/strict"
import * as BunDb from "@effect/sql-sqlite-bun/SqliteClient"
import { sql } from "drizzle-orm"
import * as Db from "drizzle-orm/effect-sqlite-bun"
import { sqliteTable, text } from "drizzle-orm/sqlite-core"
import { Effect, Layer, Stream } from "effect"
import { Jobs } from "effect-jobs"
import * as Sqlite from "effect-jobs/sqlite"
import { Confirm } from "../orders/Contracts.js"
import { confirmation } from "../orders/First.js"

const orders = sqliteTable("orders", { id: text("id").primaryKey() })

// #region setup
const example = Effect.gen(function* () {
  const db = yield* Db.makeWithDefaults()

  yield* db.transaction((tx) =>
    Effect.gen(function* () {
      for (const statement of Sqlite.migration) {
        yield* tx.run(sql.raw(statement))
      }

      yield* tx.run(sql`create table orders (id text primary key)`)
    })
  )

  const Local = Layer.merge(Jobs.client(Confirm), Jobs.worker(confirmation)).pipe(
    Layer.provide(Sqlite.layer(db))
  )
  // #endregion setup

  yield* Effect.gen(function* () {
    const save = (id: string) =>
      Effect.gen(function* () {
        yield* db.insert(orders).values({ id })

        return yield* Confirm.submit({ orderId: id }, { key: "checkout" })
      })

    const run = yield* Jobs.transaction(save("041"))
    const failure = yield* Effect.flip(Jobs.transaction(save("042")))
    assert.equal(failure._tag, "Conflict")
    assert.deepEqual(yield* db.select().from(orders), [{ id: "041" }])
    assert.equal((yield* Jobs.drain()).started, 1)
    assert.equal(yield* run.await, "Receipt for 041")

    assert.deepEqual(
      (yield* Stream.runCollect(run.events)).map((event) => event.state),
      ["Queued", "Running", "Succeeded"]
    )
  }).pipe(Effect.provide(Local))
})

await Effect.runPromise(
  // @effect-diagnostics-next-line unstableApiUsage:off
  example.pipe(Effect.provide(BunDb.layer({ filename: ":memory:", foreignKeys: true })))
)
