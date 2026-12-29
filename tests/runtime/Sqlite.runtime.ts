import * as BunDb from "@effect/sql-sqlite-bun/SqliteClient"
import { sql } from "drizzle-orm"
import * as Db from "drizzle-orm/effect-sqlite-bun"
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core"
import { Effect, Layer, Schema, Stream } from "effect"
import { expect, it } from "vitest"
import { Job, Jobs } from "../../src/index.js"
import * as Sqlite from "../../src/Sqlite.js"
import * as Storage from "./Storage.js"

const orders = sqliteTable("orders", { id: integer("id").primaryKey(), note: text("note").notNull() })
const Send = Job.make("Send", { input: Schema.Int, success: Schema.String })

const database = Effect.gen(function* () {
  const db = yield* Db.makeWithDefaults()

  yield* db.transaction((tx) =>
    Effect.gen(function* () {
      for (const statement of Sqlite.migration) {
        yield* tx.run(sql.raw(statement))
      }

      yield* tx.run(sql`create table orders (id integer primary key, note text not null)`)
    })
  )

  return db
})

const memory = (foreignKeys: boolean) => BunDb.layer({ filename: ":memory:", foreignKeys })

Storage.suite((namespace, test, cleanup) =>
  Effect.runPromise(
    Effect.flatMap(database, (db) =>
      Effect.provide(test, Storage.provide(Sqlite.layer(db, { namespace, ...(cleanup ? { cleanup } : {}) })))
    ).pipe(Effect.provide(memory(false)))
  )
)

it("atomically commits both tables, rolls back a failed savepoint and closes a caught conflict", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const db = yield* database
      const handler = Send.handle((id) => Effect.succeed(`sent:${id}`))

      const layer = Layer.mergeAll(Jobs.client(Send), Jobs.worker(handler), Jobs.Admin.layer).pipe(
        Layer.provide(Sqlite.layer(db))
      )

      const create = (id: number, key: string) =>
        Effect.gen(function* () {
          yield* db.insert(orders).values({ id, note: "created" })

          return yield* Send.submit(id, { key })
        })

      yield* Effect.gen(function* () {
        expect((yield* Effect.flip(Send.submit(1)))._tag).toBe("TransactionRequired")

        const handle = yield* Jobs.transaction(
          Effect.gen(function* () {
            const handle = yield* create(1, "order")

            yield* Effect.ignore(
              Jobs.transaction(Effect.andThen(create(2, "inner"), Effect.fail("rollback")))
            )

            return handle
          })
        )

        const failure = yield* Effect.flip(Jobs.transaction(Effect.ignore(create(3, "order"))))
        expect(failure).toMatchObject({ _tag: "TransactionRequired", reason: "rollback-only" })
        expect(yield* db.select().from(orders)).toEqual([{ id: 1, note: "created" }])
        expect((yield* Jobs.drain()).started).toBe(1)
        expect(yield* handle.await).toBe("sent:1")

        expect((yield* Stream.runCollect(handle.events)).map((event) => event.state)).toEqual([
          "Queued",
          "Running",
          "Succeeded"
        ])

        const admin = yield* Jobs.Admin
        expect(yield* Stream.runCollect(admin.runs())).toHaveLength(1)
      }).pipe(Effect.provide(layer))
    }).pipe(Effect.provide(memory(true)))
  ))
