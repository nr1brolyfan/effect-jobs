import { NodeRuntime } from "@effect/platform-node"
import { sql } from "drizzle-orm"
import * as Pg from "drizzle-orm/postgres/effect"
import { Jobs } from "effect-jobs"
import * as Postgres from "effect-jobs/postgres"
import * as Array from "effect/Array"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Order from "effect/Order"
import * as Ref from "effect/Ref"
import * as Schedule from "effect/Schedule"
import { assert } from "vitest"
import { postgres } from "../../../../tests/runtime/Database.ts"
import { Confirm } from "../../examples/docs/orders/Contracts.ts"
import { connection, install, invoices, orders } from "../../examples/docs/orders/Database.ts"
import { api, checkout, replay } from "../../examples/docs/orders/PlaceOrder.ts"
import { Mail, worker } from "../../examples/docs/orders/Worker.ts"

NodeRuntime.runMain(
  Effect.scoped(
    Effect.gen(function* () {
      const instance = yield* Effect.acquireRelease(Effect.sync(postgres), (db) =>
        Effect.sync(() => db.close())
      )

      const client = connection(instance.url)

      const ready = Effect.gen(function* () {
        const db = yield* Pg.makeWithDefaults()
        // oxlint-disable-next-line effect-jobs/no-raw-sql -- Probe the connection before any tables exist.
        yield* db.execute(sql`select 1`)
      })

      yield* ready.pipe(Effect.provide(client), Effect.retry({ times: 40, schedule: Schedule.spaced(250) }))

      const check = Effect.gen(function* () {
        yield* install
        const db = yield* Pg.makeWithDefaults()
        const place = yield* api
        const both = yield* checkout
        assert.strictEqual(yield* replay, true)
        assert.strictEqual((yield* Effect.flip(place("041", "other")))._tag, "OrderConflict")

        const reject = Jobs.transaction(
          Effect.gen(function* () {
            yield* db.insert(orders).values({ id: "043", sku: "paper" })
            yield* Confirm.submit({ orderId: "043" }, { key: "043" })

            return yield* Effect.fail("rejected" as const)
          })
        ).pipe(Effect.provide(Jobs.client(Confirm).pipe(Layer.provide(Postgres.layer(db)))))

        assert.strictEqual(yield* Effect.flip(reject), "rejected")
        assert.deepEqual(yield* db.select().from(orders), [{ id: "041", sku: "book" }])
        yield* both("042", "pen")
        const sent = yield* Ref.make<ReadonlyArray<string>>([])
        const layer = yield* worker

        const send: Mail["Service"]["send"] = (key) =>
          Ref.update(sent, Array.append(key)).pipe(Effect.as(key))

        const pass = Jobs.drain({ limit: 10 }).pipe(
          Effect.provide(layer),
          Effect.provideService(Mail, {
            send
          })
        )

        yield* pass
        yield* pass

        assert.deepEqual(Array.sort(yield* Ref.get(sent), Order.String), [
          "confirmation:041",
          "confirmation:042",
          "invoice:042"
        ])

        assert.deepEqual(yield* db.select().from(invoices), [{ orderId: "042" }])
      })

      yield* check.pipe(Effect.provide(client), Effect.timeout("30 seconds"))
    })
  )
)
