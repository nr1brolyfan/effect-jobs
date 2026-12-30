import { and, asc, eq, sql } from "drizzle-orm"
import { bigint, pgTable, text, timestamp } from "drizzle-orm/pg-core"
import * as Pg from "drizzle-orm/postgres/effect"
import * as Array from "effect/Array"
import * as Effect from "effect/Effect"
import * as MutableRef from "effect/MutableRef"
import * as Option from "effect/Option"
import * as Record from "effect/Record"
import { runs } from "../../../src/drizzle/PostgresTables.ts"
import * as Where from "../../../src/drizzle/Predicates.ts"

const statements = pgTable("pg_stat_statements", { query: text("query") })

const activity = pgTable("pg_stat_activity", {
  database: text("datname"),
  state: text("state"),
  query: text("query"),
  start: timestamp("query_start", { withTimezone: true }),
  wait: text("wait_event_type")
})

const tables = pgTable("pg_stat_user_tables", {
  name: text("relname"),
  live: bigint("n_live_tup", { mode: "number" }),
  dead: bigint("n_dead_tup", { mode: "number" }),
  sequentialRows: bigint("seq_tup_read", { mode: "number" }),
  vacuums: bigint("autovacuum_count", { mode: "number" }),
  analyzes: bigint("autoanalyze_count", { mode: "number" })
})

// Classify at the server. No statement text, query identifier or argument crosses this boundary.
const category = (query: typeof activity.query | typeof statements.query) => sql<string>`case
  when ${query} like 'select % as "soak_probe"%' then 'observer'
  when ${query} like 'select "available_at"%' then 'availability'
  when ${query} like 'select "created_at"%' then 'creation'
  when ${query} like 'select "sequence"%nulls first%' then 'routing'
  when ${query} like 'select "sequence"%"routed" = true%'
    or ${query} like 'select "sequence"%"priority" desc%' then 'candidates'
  when ${query} like 'select "sequence"%skip locked%' then 'skipLocked'
  when ${query} like 'select "sequence"%for update%' then 'locking'
  when ${query} like 'select "sequence"%' then 'otherRunRead'
  when ${query} like 'autovacuum:%' then 'maintenance'
  when ${query} like 'update "ej_runs"%' then 'update'
  when ${query} like 'insert into "ej_runs"%' then 'insert'
  when ${query} like 'insert into "ej_events"%' then 'event'
  when ${query} like 'delete from "ej_runs"%' then 'delete'
  when ${query} like '%pg_stat_%' then 'observer'
  else 'other'
end`

const slow = sql<string | null>`case
  when ${activity.state} = 'active' and ${activity.start} < statement_timestamp() - interval '25 ms'
  then ${category(activity.query)}
end`

const totals = {
  calls: sql`sum(calls)`.mapWith(Number),
  rows: sql`sum(rows)`.mapWith(Number),
  planMs: sql`round(sum(total_plan_time))`.mapWith(Number),
  execMs: sql`round(sum(total_exec_time))`.mapWith(Number),
  readMs: sql`round(sum(blk_read_time))`.mapWith(Number),
  writeMs: sql`round(sum(blk_write_time))`.mapWith(Number),
  hits: sql`sum(shared_blks_hit)`.mapWith(Number),
  reads: sql`sum(shared_blks_read)`.mapWith(Number),
  spilled: sql`sum(temp_blks_written)`.mapWith(Number),
  walBytes: sql`sum(wal_bytes)`.mapWith(Number)
}

export const connect = Effect.gen(function* () {
  const db = yield* Pg.makeWithDefaults()
  yield* db.execute(sql`create extension pg_stat_statements`)
  const label = category(statements.query)

  const counters = db
    .select({ label, ...totals })
    .from(statements)
    .groupBy(label)

  const previous = MutableRef.make(yield* counters)

  const report = Effect.gen(function* () {
    const history = yield* db.select().from(tables).where(eq(tables.name, "ej_runs"))

    const [pending] = yield* db
      .select({ createdAt: sql`${runs.createdAt}`.mapWith(runs.createdAt).as("soak_probe") })
      .from(runs)
      .where(and(eq(runs.space, "default"), Where.unrouted(runs), Where.unfinished(runs)))
      .orderBy(asc(runs.createdAt))
      .limit(1)

    const [ready] = yield* db
      .select({ availableAt: sql`${runs.availableAt}`.mapWith(runs.availableAt).as("soak_probe") })
      .from(runs)
      .where(and(eq(runs.space, "default"), Where.routedReady(runs)))
      .orderBy(asc(runs.availableAt))
      .limit(1)

    const current = yield* counters
    const prior = MutableRef.getAndSet(previous, current)

    const queries = Array.map(current, ({ label, ...values }) => {
      const last = Array.findFirst(prior, (row) => row.label === label)

      return {
        label,
        ...Record.map(values, (value, key) => value - (Option.getOrUndefined(last)?.[key] ?? 0))
      }
    })

    return {
      history: history[0],
      queries,
      oldestUnroutedAt: pending?.createdAt,
      earliestReadyAt: ready?.availableAt
    }
  })

  const sessions = db
    .select({ state: activity.state, slow, wait: activity.wait })
    .from(activity)
    .where(eq(activity.database, "postgres"))

  return { report, sessions }
})
