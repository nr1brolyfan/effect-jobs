import { sql } from "drizzle-orm"
import * as Pg from "drizzle-orm/postgres/effect"
import * as Effect from "effect/Effect"
import * as Schedule from "effect/Schedule"
import * as Postgres from "../../src/Postgres.ts"
import * as Database from "../runtime/Database.ts"

export const database = Effect.acquireRelease(Effect.sync(Database.postgres), (instance) =>
  Effect.sync(instance.close)
)

export const connect = (instance: ReturnType<typeof Database.postgres>) =>
  Pg.DrizzlePostgresClient.layer({ url: instance.url, maxConnections: 16 })

const ready = Effect.gen(function* () {
  const db = yield* Pg.makeWithDefaults()
  // oxlint-disable-next-line effect-jobs/no-raw-sql -- Probe the connection before any tables exist.
  yield* db.execute(sql`select 1`)
})

export const wait = (instance: ReturnType<typeof Database.postgres>) =>
  Effect.provide(ready, connect(instance)).pipe(Effect.retry({ times: 40, schedule: Schedule.spaced(250) }))

export const migrate = (statements: ReadonlyArray<string> = Postgres.migration) =>
  Effect.gen(function* () {
    const db = yield* Pg.makeWithDefaults()

    yield* db.transaction((tx) =>
      // oxlint-disable-next-line effect-jobs/no-raw-sql -- Apply the registered migration statements byte for byte.
      Effect.forEach(statements, (statement) => tx.execute(sql.raw(statement)), { discard: true })
    )

    return db
  })
