import * as Pg from "drizzle-orm/postgres/effect"
import { Job, Jobs } from "effect-jobs"
import * as Postgres from "effect-jobs/postgres"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { Confirm, Deliver, Invoice, Orders } from "./Contracts.js"
import { invoices } from "./Database.js"

// #region mail
export class Mail extends Context.Service<
  Mail,
  {
    readonly send: (key: string, orderId: string) => Effect.Effect<string, Job.Transient>
  }
>()("orders/Mail") {}

const confirm = Confirm.handle((order) =>
  Effect.gen(function* () {
    const mail = yield* Mail

    return yield* mail.send(`confirmation:${order.orderId}`, order.orderId)
  })
)

const deliver = Deliver.handle((order) =>
  Effect.gen(function* () {
    const mail = yield* Mail
    yield* mail.send(`invoice:${order.orderId}`, order.orderId)
  })
)
// #endregion mail

export const worker = Effect.gen(function* () {
  const db = yield* Pg.makeWithDefaults()

  // #region handoff
  const invoice = Invoice.handle((order) =>
    Jobs.transaction(
      Effect.gen(function* () {
        yield* db.insert(invoices).values(order).onConflictDoNothing()
        yield* Deliver.submit(order, { key: order.orderId })
      })
    ).pipe(Effect.catchTags({ Conflict: Effect.die, EffectDrizzleQueryError: Effect.die }))
  )
  // #endregion handoff

  // #region worker
  const Store = Postgres.layer(db)

  return Jobs.worker(Orders.handlers(confirm, invoice, deliver), { capacity: 4 }).pipe(
    Layer.provide(Jobs.client(Orders)),
    Layer.provide(Store)
  )
  // #endregion worker
})

export const poll = Effect.flatMap(worker, (layer) => Jobs.run.pipe(Effect.provide(layer)))
