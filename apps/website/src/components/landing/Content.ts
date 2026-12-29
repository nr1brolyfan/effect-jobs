/** Checked against LandingExample.ts by tests/landing/Content.test.ts. */
export const transaction = `const placeOrder = (input: OrderInput) =>
  Jobs.transaction(
    Effect.gen(function* () {
      yield* db.insert(orders).values(input)

      return yield* Confirm.submit(
        { orderId: input.orderId },
        { key: input.operationId }
      )
    })
  )`

export const rollback = `const rollbackOrder = (input: OrderInput) =>
  Jobs.transaction(
    Effect.gen(function* () {
      yield* db.insert(orders).values(input)
      yield* Confirm.submit(
        { orderId: input.orderId },
        { key: input.operationId }
      )
      return yield* new OrderRejected()
    })
  )`

export const shared = `export const Confirm = Job.make("Confirm", {
  queue: "orders",
  input: Schema.Struct({
    orderId: Schema.NonEmptyString
  })
})`

export const handler = `const handler = Confirm.handle((input) =>
  Effect.gen(function* () {
    const run = yield* Job.Current
    const emails = yield* TransactionalEmails
    yield* emails.send({
      deliveryKey: run.id,
      orderId: input.orderId
    })
  })
)`

export const execution = `const Worker = Jobs.worker(handler, {
  capacity: 2
}).pipe(Layer.provide(Store))

return yield* Jobs.drain({ limit: 20 }).pipe(
  Effect.provide(Worker)
)`

export const apiSetup = `import { Confirm } from "./shared/jobs/orders.js"

const Client = Jobs.client(Confirm).pipe(
  Layer.provide(Postgres.layer(db))
)`

export const workerSetup = `import { Confirm } from "./shared/jobs/orders.js"

const Store = Postgres.layer(db)`
