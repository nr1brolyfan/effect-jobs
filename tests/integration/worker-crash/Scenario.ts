import { integer, pgTable, text } from "drizzle-orm/pg-core"
import * as Pg from "drizzle-orm/postgres/effect"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { Job } from "../../../src/index.ts"

export const Deliver = Job.make("Deliver", { input: Schema.String, success: Schema.String })
export const requests = pgTable("requests", {
  key: text("key").notNull(),
  run: text("run").notNull(),
  attempt: integer("attempt").primaryKey()
})
export const ledger = pgTable("ledger", { key: text("key").primaryKey() })

export const provider = Effect.gen(function* () {
  const db = yield* Pg.makeWithDefaults()

  return (afterCommit: Effect.Effect<void>) =>
    Deliver.handle(
      Effect.fnUntraced(function* (key) {
        const current = yield* Job.Current

        yield* db
          .transaction((tx) =>
            Effect.gen(function* () {
              yield* tx.insert(requests).values({ key, run: current.id, attempt: current.attempt })
              yield* tx.insert(ledger).values({ key }).onConflictDoNothing()
            })
          )
          .pipe(Effect.orDie)

        yield* afterCommit

        return key
      })
    )
})
