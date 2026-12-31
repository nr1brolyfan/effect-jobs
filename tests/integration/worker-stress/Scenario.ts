import { eq, sql } from "drizzle-orm"
import { integer, pgTable, text } from "drizzle-orm/pg-core"
import type * as Pg from "drizzle-orm/postgres/effect"
import * as Array from "effect/Array"
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import { Job } from "../../../src/index.ts"

export type Database = Effect.Success<ReturnType<typeof Pg.makeWithDefaults>>
export class StressFailure extends Data.TaggedError("StressFailure")<{ message: string }> {}
export const Deliver = Job.make("Deliver", { input: Schema.String, success: Schema.String })
export const slots = Array.makeBy(8, (i) => `worker-${i}`)
export const probes = Array.makeBy(slots.length, (i) => `probe:${i}`)
export const retries = Array.makeBy(8, (i) => `retry:${i}`)
export const cancellations = Array.makeBy(8, (i) => `cancel:${i}`)
export const bulk = [...retries, ...cancellations, ...Array.makeBy(48, (i) => `deliver:${i}`)]
export const keys = [...probes, ...bulk]

export const submissions = pgTable("submissions", {
  key: text("key").notNull(),
  worker: text("worker").notNull(),
  run: text("run").notNull(),
  outcome: text("outcome").notNull()
})
export const requests = pgTable("requests", {
  key: text("key").notNull(),
  run: text("run").notNull(),
  attempt: integer("attempt").notNull(),
  worker: text("worker").notNull()
})
export const ledger = pgTable("ledger", { key: text("key").primaryKey() })
export const gates = pgTable("gates", { phase: text("phase").primaryKey() })

export const install = (db: Database) =>
  Effect.gen(function* () {
    // oxlint-disable-next-line effect-jobs/no-raw-sql -- Install the submissions table with application-owned DDL.
    yield* db.execute(sql`create table submissions (
      key text, worker text, run text not null, outcome text not null, primary key(key, worker)
    )`)

    // oxlint-disable-next-line effect-jobs/no-raw-sql -- Install the requests table with application-owned DDL.
    yield* db.execute(sql`create table requests (
      key text not null, run text not null, attempt integer not null, worker text not null
    )`)

    // oxlint-disable-next-line effect-jobs/no-raw-sql -- Install the ledger table with application-owned DDL.
    yield* db.execute(sql`create table ledger (key text primary key)`)
    // oxlint-disable-next-line effect-jobs/no-raw-sql -- Install the gates table with application-owned DDL.
    yield* db.execute(sql`create table gates (phase text primary key)`)
  })

export const waitFor = <A, E>(phase: string, query: Effect.Effect<ReadonlyArray<A>, E>, expected: number) =>
  query.pipe(
    Effect.repeat({ until: (rows) => rows.length >= expected, schedule: Schedule.spaced(40) }),
    Effect.timeoutOrElse({
      duration: "30 seconds",
      orElse: () =>
        Effect.fail(new StressFailure({ message: `Timed out waiting for ${phase} (${expected})` }))
    })
  )

export const gate = (db: Database, phase: string) =>
  waitFor(phase, db.select().from(gates).where(eq(gates.phase, phase)), 1)
