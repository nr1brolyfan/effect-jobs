// Actual pinned Drizzle/native PgClient transaction joining; no library-owned pool.
// @effect-diagnostics unstableApiUsage:off
import { Duration, Effect, Redacted } from "effect"
import * as Reactivity from "effect/reactivity/Reactivity"
import * as Pg from "@effect/sql-pg/PgClient"
import { sql } from "drizzle-orm"
import * as Drizzle from "drizzle-orm/effect-postgres"
import { bigint, pgSchema, text } from "drizzle-orm/pg-core"
import * as Jobs from "effect-jobs/PostgreSqlJobs"
import * as Native from "effect-jobs/PostgreSqlNative"
import { PostgreSqlApplication } from "effect-jobs/PostgreSqlTransaction"
import type { JobOperatorExpected } from "effect-jobs/JobOperators"

export const cancel = (
  connectionString: string,
  schema: string,
  expected: JobOperatorExpected,
  rollback = false
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const client = yield* Pg.make({
        url: Redacted.make(connectionString),
        maxConnections: 2,
        minConnections: 0,
        prepare: false,
        connectTimeout: "2 seconds",
        acquireTimeout: "2 seconds",
        startupParameters: {
          statement_timeout: "2000",
          lock_timeout: "1000",
          idle_in_transaction_session_timeout: "5000"
        }
      })
      const jobs = yield* Jobs.make({
        schema,
        operationResponseBudget: Duration.millis(500)
      }).pipe(
        Effect.provideService(
          PostgreSqlApplication,
          Native.make({ client, operationTimeout: Duration.millis(2000) })
        )
      )
      const db = yield* Drizzle.makeWithDefaults().pipe(
        Effect.provideService(Pg.PgClient, client)
      )
      const receipts = pgSchema(schema).table("drizzle_operator_receipts", {
        jobId: text("job_id").primaryKey(),
        xid: bigint("xid", { mode: "bigint" }).notNull()
      })
      return yield* client.withTransaction(
        Effect.gen(function* () {
          const result = yield* jobs.operators.cancel(expected)
          yield* db.insert(receipts).values({
            jobId: expected.jobId,
            xid: sql`txid_current()`
          })
          if (rollback) {
            return yield* Effect.fail("fixture-rollback" as const)
          }
          return result
        })
      )
    })
  ).pipe(Effect.provide(Reactivity.layer))
