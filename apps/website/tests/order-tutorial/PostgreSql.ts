import assert from "node:assert/strict"
import { sql } from "drizzle-orm"
import * as Pg from "drizzle-orm/postgres/effect"
import { Effect, Layer, Schedule } from "effect"
import { Jobs } from "effect-jobs"
import * as Postgres from "effect-jobs/postgres"
import { postgres } from "../../../../tests/runtime/Database.js"
import { Confirm } from "../../examples/docs/orders/Contracts.js"
import { connection, install, invoices, orders } from "../../examples/docs/orders/Database.js"
import { api, checkout, replay } from "../../examples/docs/orders/PlaceOrder.js"
import { Mail, worker } from "../../examples/docs/orders/Worker.js"

const instance = postgres()

try {
  const client = connection(instance.url)

  const ready = Effect.gen(function* () {
    const db = yield* Pg.makeWithDefaults()
    yield* db.execute(sql`select 1`)
  })

  await Effect.runPromise(
    ready.pipe(Effect.provide(client), Effect.retry({ times: 40, schedule: Schedule.spaced(250) }))
  )

  const check = Effect.gen(function* () {
    yield* install
    const db = yield* Pg.makeWithDefaults()
    const place = yield* api
    const both = yield* checkout
    assert.equal(yield* replay, true)
    assert.equal((yield* Effect.flip(place("041", "other")))._tag, "OrderConflict")

    const reject = Jobs.transaction(
      Effect.gen(function* () {
        yield* db.insert(orders).values({ id: "043", sku: "paper" })
        yield* Confirm.submit({ orderId: "043" }, { key: "043" })

        return yield* Effect.fail("rejected" as const)
      })
    ).pipe(Effect.provide(Jobs.client(Confirm).pipe(Layer.provide(Postgres.layer(db)))))

    assert.equal(yield* Effect.flip(reject), "rejected")
    assert.deepEqual(yield* db.select().from(orders), [{ id: "041", sku: "book" }])
    yield* both("042", "pen")
    const sent: string[] = []
    const layer = yield* worker

    const pass = Jobs.drain({ limit: 10 }).pipe(
      Effect.provide(layer),
      Effect.provideService(Mail, {
        send: (key) =>
          Effect.sync(() => {
            sent.push(key)

            return key
          })
      })
    )

    yield* pass
    yield* pass
    assert.deepEqual(sent.sort(), ["confirmation:041", "confirmation:042", "invoice:042"])
    assert.deepEqual(yield* db.select().from(invoices), [{ orderId: "042" }])
  })

  await Effect.runPromise(check.pipe(Effect.provide(client), Effect.timeout("30 seconds")))
} finally {
  instance.close()
}
