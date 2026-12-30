import { sql } from "drizzle-orm"
import { pgTable, text } from "drizzle-orm/pg-core"
import * as Pg from "drizzle-orm/postgres/effect"
import * as Postgres from "effect-jobs/postgres"
import * as Effect from "effect/Effect"
import type * as Redacted from "effect/Redacted"

export const orders = pgTable("orders", {
  id: text("id").primaryKey(),
  sku: text("sku").notNull()
})
export const invoices = pgTable("invoices", { orderId: text("order_id").primaryKey() })

// #region connection
export const connection = (url: Redacted.Redacted<string>) => Pg.DrizzlePostgresClient.layer({ url })
// #endregion connection

// #region migration
export const install = Effect.gen(function* () {
  const db = yield* Pg.makeWithDefaults()

  yield* db.transaction((tx) =>
    Effect.gen(function* () {
      // oxlint-disable-next-line effect-jobs/no-raw-sql -- Apply the registered migration statements byte for byte.
      yield* Effect.forEach(Postgres.migration, (statement) => tx.execute(sql.raw(statement)), {
        discard: true
      })

      // oxlint-disable-next-line effect-jobs/no-raw-sql -- Install the orders table with application-owned DDL.
      yield* tx.execute(sql`create table orders (id text primary key, sku text not null)`)
      // oxlint-disable-next-line effect-jobs/no-raw-sql -- Install the invoices table with application-owned DDL.
      yield* tx.execute(sql`create table invoices (order_id text primary key references orders(id))`)
    })
  )
})
// #endregion migration
