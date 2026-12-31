import { and, asc, eq, sql, sum } from "drizzle-orm"
import { bigint, doublePrecision, numeric, pgTable, text, timestamp } from "drizzle-orm/pg-core"
import * as Pg from "drizzle-orm/postgres/effect"
import * as Array from "effect/Array"
import * as Effect from "effect/Effect"
import * as MutableRef from "effect/MutableRef"
import * as Option from "effect/Option"
import * as Record from "effect/Record"
import { runs } from "../../../src/drizzle/PostgresTables.ts"
import * as Where from "../../../src/drizzle/Predicates.ts"

const statements = pgTable("pg_stat_statements", {
  query: text("query"),
  calls: bigint("calls", { mode: "number" }),
  rows: bigint("rows", { mode: "number" }),
  plan: doublePrecision("total_plan_time"),
  execution: doublePrecision("total_exec_time"),
  read: doublePrecision("blk_read_time"),
  write: doublePrecision("blk_write_time"),
  hits: bigint("shared_blks_hit", { mode: "number" }),
  reads: bigint("shared_blks_read", { mode: "number" }),
  spilled: bigint("temp_blks_written", { mode: "number" }),
  walBytes: numeric("wal_bytes")
})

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
// oxlint-disable-next-line effect-jobs/no-raw-sql -- Classify statements on the server so query text never leaves PostgreSQL.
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

// oxlint-disable-next-line effect-jobs/no-raw-sql -- Measure active queries against the server statement timestamp.
const slow = sql<string | null>`case
  when ${activity.state} = 'active' and ${activity.start} < statement_timestamp() - interval '25 ms'
  then ${category(activity.query)}
end`

// oxlint-disable-next-line effect-jobs/no-raw-sql -- Round aggregate timings once on the server before computing deltas.
const millis = (column: Parameters<typeof sum>[0]) => sql`round(${sum(column)})`.mapWith(Number)

const totals = {
  calls: sum(statements.calls).mapWith(Number),
  rows: sum(statements.rows).mapWith(Number),
  planMs: millis(statements.plan),
  execMs: millis(statements.execution),
  readMs: millis(statements.read),
  writeMs: millis(statements.write),
  hits: sum(statements.hits).mapWith(Number),
  reads: sum(statements.reads).mapWith(Number),
  spilled: sum(statements.spilled).mapWith(Number),
  walBytes: sum(statements.walBytes).mapWith(Number)
}

export const connect = Effect.gen(function* () {
  const db = yield* Pg.makeWithDefaults()
  // oxlint-disable-next-line effect-jobs/no-raw-sql -- Enable statement statistics only in this disposable database.
  yield* db.execute(sql`create extension pg_stat_statements`)
  const label = category(statements.query)

  const counters = db
    .select({ label, ...totals })
    .from(statements)
    .groupBy(label)

  const previous = MutableRef.make(yield* counters)

  const report = Effect.gen(function* () {
    const history = yield* db.select().from(tables).where(eq(tables.name, "ej_runs"))

    const [pending] = yield* (
      db
        // oxlint-disable-next-line effect-jobs/no-raw-sql -- Mark the observer query with a SQL alias so it is excluded from workload metrics.
        .select({ createdAt: sql`${runs.createdAt}`.mapWith(runs.createdAt).as("soak_probe") })
        .from(runs)
        .where(and(eq(runs.space, "default"), Where.unrouted(runs), Where.unfinished(runs)))
        .orderBy(asc(runs.createdAt))
        .limit(1)
    )

    const [ready] = yield* (
      db
        // oxlint-disable-next-line effect-jobs/no-raw-sql -- Mark the observer query with a SQL alias so it is excluded from workload metrics.
        .select({ availableAt: sql`${runs.availableAt}`.mapWith(runs.availableAt).as("soak_probe") })
        .from(runs)
        .where(and(eq(runs.space, "default"), Where.routedReady(runs)))
        .orderBy(asc(runs.availableAt))
        .limit(1)
    )

    const current = yield* counters
    const prior = MutableRef.getAndSet(previous, current)

    const queries = Array.map(current, ({ label, ...values }) => {
      const last = Array.findFirst(prior, (row) => row.label === label)

      return {
        label,
        ...Record.map(values, (value, key) => (value ?? 0) - (Option.getOrUndefined(last)?.[key] ?? 0))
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
