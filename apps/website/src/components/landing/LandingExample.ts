import { integer, pgTable, text } from "drizzle-orm/pg-core"
import * as Pg from "drizzle-orm/postgres/effect"
import { Job, Jobs } from "effect-jobs"
import * as Postgres from "effect-jobs/postgres"
import * as Context from "effect/Context"
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
// #region setupImport
import { Confirm } from "./shared/jobs/orders.ts"
// #endregion setupImport

interface OrderInput {
  readonly orderId: string
  readonly operationId: string
  readonly sku: string
  readonly quantity: number
}

const orders = pgTable("orders", {
  operationId: text("operation_id").primaryKey(),
  orderId: text("order_id").notNull().unique(),
  sku: text("sku").notNull(),
  quantity: integer("quantity").notNull()
})

class OrderRejected extends Data.TaggedError("OrderRejected")<{}> {}

export class TransactionalEmails extends Context.Service<
  TransactionalEmails,
  {
    readonly send: (message: {
      readonly deliveryKey: string
      readonly orderId: string
    }) => Effect.Effect<void, Job.Transient>
  }
>()("landing/TransactionalEmails") {}

export const api = Effect.gen(function* () {
  const db = yield* Pg.makeWithDefaults()

  // #region apiSetup
  const Client = Jobs.client(Confirm).pipe(Layer.provide(Postgres.layer(db)))
  // #endregion apiSetup

  // #region transaction
  const placeOrder = (input: OrderInput) =>
    Jobs.transaction(
      Effect.gen(function* () {
        yield* db.insert(orders).values(input)

        return yield* Confirm.submit({ orderId: input.orderId }, { key: input.operationId })
      })
    )
  // #endregion transaction

  // #region rollback
  const rollbackOrder = (input: OrderInput) =>
    Jobs.transaction(
      Effect.gen(function* () {
        yield* db.insert(orders).values(input)

        yield* Confirm.submit({ orderId: input.orderId }, { key: input.operationId })

        return yield* new OrderRejected()
      })
    )
  // #endregion rollback

  const place = (input: OrderInput) => placeOrder(input).pipe(Effect.provide(Client))

  const reject = (input: OrderInput) => rollbackOrder(input).pipe(Effect.provide(Client))

  return {
    place,
    reject
  }
})

export const processJobs = Effect.gen(function* () {
  const db = yield* Pg.makeWithDefaults()
  // #region workerSetup
  const Store = Postgres.layer(db)
  // #endregion workerSetup

  // #region handler
  const handler = Confirm.handle((input) =>
    Effect.gen(function* () {
      const run = yield* Job.Current
      const emails = yield* TransactionalEmails

      yield* emails.send({
        deliveryKey: run.id,
        orderId: input.orderId
      })
    })
  )
  // #endregion handler

  // #region execution
  const Worker = Jobs.worker(handler, {
    capacity: 2
  }).pipe(Layer.provide(Store))

  return yield* Jobs.drain({ limit: 20 }).pipe(Effect.provide(Worker))
  // #endregion execution
})
