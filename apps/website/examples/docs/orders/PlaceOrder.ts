import { eq } from "drizzle-orm"
import * as Pg from "drizzle-orm/postgres/effect"
import { Jobs } from "effect-jobs"
import * as Postgres from "effect-jobs/postgres"
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { Confirm, Invoice, Orders } from "./Contracts.js"
import { orders } from "./Database.js"

export class OrderConflict extends Data.TaggedError("OrderConflict")<{}> {}

// #region request
export const api = Effect.gen(function* () {
  const db = yield* Pg.makeWithDefaults()
  const Client = Jobs.client(Orders).pipe(Layer.provide(Postgres.layer(db)))

  const placeOrder = (id: string, sku: string) =>
    Jobs.transaction(
      Effect.gen(function* () {
        yield* db.insert(orders).values({ id, sku }).onConflictDoNothing()
        const [saved] = yield* db.select().from(orders).where(eq(orders.id, id))

        yield* Effect.when(Effect.fail(new OrderConflict()), Effect.succeed(saved?.sku !== sku))

        return yield* Confirm.submit({ orderId: id }, { key: id })
      })
    ).pipe(Effect.provide(Client))

  return placeOrder
})
// #endregion request

// #region both
export const checkout = Effect.gen(function* () {
  const db = yield* Pg.makeWithDefaults()
  const Client = Jobs.client(Orders).pipe(Layer.provide(Postgres.layer(db)))

  const withInvoice = (id: string, sku: string) =>
    Jobs.transaction(
      Effect.gen(function* () {
        yield* db.insert(orders).values({ id, sku })
        const confirmation = yield* Confirm.submit({ orderId: id }, { key: id })
        const invoice = yield* Invoice.submit({ orderId: id }, { key: id })

        return { confirmation, invoice }
      })
    ).pipe(Effect.provide(Client))

  return withInvoice
})
// #endregion both

// #region replay
export const replay = Effect.gen(function* () {
  const placeOrder = yield* api
  const first = yield* placeOrder("041", "book")
  const repeated = yield* placeOrder("041", "book")

  return first.id === repeated.id
})
// #endregion replay
