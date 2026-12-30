import { once } from "node:events"
import * as Pg from "drizzle-orm/postgres/effect"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"
import * as Schema from "effect/Schema"
import { Jobs } from "../../../src/index.ts"
import * as Postgres from "../../../src/Postgres.ts"
import { provider } from "./Scenario.ts"

const main = Effect.gen(function* () {
  const message: unknown = (yield* Effect.promise(() => once(process, "message")))[0]

  const url = Redacted.make(
    yield* Schema.decodeUnknownEffect(
      Schema.String.check(Schema.isPattern(/^postgres:\/\/postgres:[0-9a-f-]+@127\.0\.0\.1:\d+\/postgres$/))
    )(message)
  )

  const connection = () => Pg.DrizzlePostgresClient.layer({ url, maxConnections: 1 })

  yield* Effect.gen(function* () {
    const db = yield* Pg.makeWithDefaults()
    const deliver = yield* Effect.provide(provider, yield* Layer.build(connection()))

    const worker = Jobs.worker(deliver(Effect.never), { id: "original", lease: 3000 }).pipe(
      Layer.provide(Postgres.layer(db))
    )

    yield* Effect.provide(Jobs.drain({ limit: 1 }), worker)
  }).pipe(Effect.provide(connection()), Effect.scoped)
})

// oxlint-disable-next-line effect-jobs/no-run-effect -- Standalone process entry point.
const completion = Effect.runPromise(main)

// oxlint-disable-next-line effect-jobs/no-await -- Wait for scoped finalizers and propagate process failure.
await completion
