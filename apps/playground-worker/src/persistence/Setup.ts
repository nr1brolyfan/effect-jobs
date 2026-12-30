import { eq, sql, type SQL } from "drizzle-orm"
import { sqliteTable, text } from "drizzle-orm/sqlite-core"
import * as Sqlite from "effect-jobs/sqlite"
import * as Effect from "effect/Effect"

const versions = sqliteTable("playground_versions", { id: text().primaryKey() })
export const launches = sqliteTable("playground_launches", {
  key: text().primaryKey(),
  scenario: text().notNull(),
  run: text().notNull()
})

const revision = "playground-alpha7-v1"

/** Called by each database owner in a single Drizzle transaction before installing services. */
export const migrate = <E>(
  tx: Pick<Sqlite.Database, "select" | "insert"> & {
    readonly run: (query: SQL) => Effect.Effect<unknown, E>
  }
) =>
  Effect.gen(function* () {
    yield* tx.run(sql`create table if not exists playground_versions (id text primary key)`)
    const [installed] = yield* tx.select().from(versions).where(eq(versions.id, revision))

    yield* Effect.gen(function* () {
      yield* Effect.forEach(Sqlite.migration, (statement) => tx.run(sql.raw(statement)), { discard: true })

      yield* tx.run(
        sql`create table playground_launches (key text primary key, scenario text not null, run text not null)`
      )

      yield* tx.insert(versions).values({ id: revision })
    }).pipe(Effect.when(Effect.succeed(!installed)))
  })
