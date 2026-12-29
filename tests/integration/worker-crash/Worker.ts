import { once } from "node:events"
import * as Pg from "drizzle-orm/postgres/effect"
import { Effect, Layer, Redacted, Schema } from "effect"
import { Jobs } from "../../../src/index.js"
import * as Postgres from "../../../src/Postgres.js"
import { provider } from "./Scenario.js"

const message: unknown = (await once(process, "message"))[0]

const url = Redacted.make(
  Schema.decodeUnknownSync(
    Schema.String.check(Schema.isPattern(/^postgres:\/\/postgres:[0-9a-f-]+@127\.0\.0\.1:\d+\/postgres$/))
  )(message)
)

const connection = () => Pg.DrizzlePostgresClient.layer({ url, maxConnections: 1 })

await Effect.runPromise(
  Effect.gen(function* () {
    const db = yield* Pg.makeWithDefaults()
    const deliver = yield* Effect.provide(provider, yield* Layer.build(connection()))

    const worker = Jobs.worker(deliver(Effect.never), { id: "original", lease: 3000 }).pipe(
      Layer.provide(Postgres.layer(db))
    )

    yield* Effect.provide(Jobs.drain({ limit: 1 }), worker)
  }).pipe(Effect.provide(connection()), Effect.scoped)
)
