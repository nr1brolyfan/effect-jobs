import * as BunDb from "@effect/sql-sqlite-bun/SqliteClient"
import { sql } from "drizzle-orm"
import * as Db from "drizzle-orm/effect-sqlite-bun"
import { sqliteTable, text } from "drizzle-orm/sqlite-core"
import { Jobs } from "effect-jobs"
import * as Sqlite from "effect-jobs/sqlite"
import * as Array from "effect/Array"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Stream from "effect/Stream"
import { expect } from "vitest"
import { Confirm } from "../orders/Contracts.ts"
import { confirmation } from "../orders/First.ts"

const orders = sqliteTable("orders", { id: text("id").primaryKey() })

// #region setup
const example = Effect.gen(function* () {
  const db = yield* Db.makeWithDefaults()

  yield* db.transaction((tx) =>
    Effect.gen(function* () {
      // oxlint-disable-next-line effect-jobs/no-raw-sql -- Apply the registered migration statements byte for byte.
      yield* Effect.forEach(Sqlite.migration, (statement) => tx.run(sql.raw(statement)), { discard: true })

      // oxlint-disable-next-line effect-jobs/no-raw-sql -- Install the orders table with application-owned DDL.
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
    expect(failure._tag).toBe("Conflict")
    expect(yield* db.select().from(orders)).toStrictEqual([{ id: "041" }])
    expect((yield* Jobs.drain()).started).toBe(1)
    expect(yield* run.await).toBe("Receipt for 041")

    expect(Array.map(yield* Stream.runCollect(run.events), (event) => event.state)).toStrictEqual([
      "Queued",
      "Running",
      "Succeeded"
    ])
  }).pipe(Effect.provide(Local))
})

// oxlint-disable-next-line effect-jobs/no-run-effect -- Bun owns the standalone example runtime.
const completion = Effect.runPromise(
  // Keep the database local to this example.
  example.pipe(Effect.provide(BunDb.layer({ filename: ":memory:", foreignKeys: true })))
)

// oxlint-disable-next-line effect-jobs/no-await -- Bun must propagate a failed check to the process exit status.
await completion
