import * as PgClient from "@effect/sql-pg/PgClient"
import { Config, Duration, Effect, Schema } from "effect"
import * as Job from "effect-jobs/Job"
import { JobFailures } from "effect-jobs/JobFailure"
import * as JobFlow from "effect-jobs/JobFlow"
import * as JobQueue from "effect-jobs/JobQueue"
import * as PostgreSqlFlow from "effect-jobs/PostgreSqlFlow"
import * as PostgreSqlNative from "effect-jobs/PostgreSqlNative"
import * as PostgreSqlSchema from "effect-jobs/PostgreSqlSchema"
// The executable example uses @effect/sql-pg 4.1.3.
// @effect-diagnostics unstableApiUsage:off

// #region storage
const mapping = PostgreSqlSchema.tables({ schema: "stock_flow" })

export const migrationSql = `
CREATE SCHEMA stock_flow;
${PostgreSqlSchema.migration(mapping)}
${PostgreSqlFlow.migration(mapping)}
CREATE TABLE stock_flow.totals (root_id text PRIMARY KEY, units integer NOT NULL);
`
// #endregion storage

// #region contract
const contracts = Effect.gen(function* () {
  const reports = yield* JobQueue.make("reports")
  const counts = yield* JobQueue.make("counts")
  const Units = Schema.Int.pipe(Schema.check(Schema.isBetween({ minimum: 0, maximum: 1000000 })))
  const Shelves = Schema.Array(Units).pipe(Schema.check(Schema.isMaxLength(100)))
  const count = yield* Job.make({ name: "stock.count", payload: Shelves })

  const report = yield* JobFlow.make({
    name: "stock.report",
    payload: Schema.Struct({ west: Shelves, east: Shelves }),
    children: { count: { job: count, queue: counts, result: Schema.Int } },
    join: "allSucceeded"
  })

  return { reports, counts, report }
})
// #endregion contract

export const make = Effect.gen(function* () {
  const { reports, counts, report } = yield* contracts
  const client = yield* PgClient.PgClient

  // #region runtime
  const pg = yield* PostgreSqlFlow.make({
    ...mapping,
    operationResponseBudget: Duration.millis(100)
  }).pipe(Effect.provide(PostgreSqlNative.layer({ client, operationTimeout: Duration.seconds(2) })))

  const request = (operationId: string) =>
    pg.withTransaction(report, (enqueue) =>
      enqueue({
        operation: "stock.snapshot",
        operationId,
        queue: reports,
        payload: { west: [2, 3], east: [4, 1, 2] }
      })
    )
  // #endregion runtime

  // #region handlers
  const handlers = yield* JobFlow.handlers(report, reports, {
    fanOut: (parent, plan) =>
      Effect.succeed([
        plan.group("count", [
          { key: "west", payload: parent.payload.west },
          { key: "east", payload: parent.payload.east }
        ])
      ]),
    children: {
      count: (child) => Effect.succeed(child.payload.reduce((sum, units) => sum + units, 0))
    },
    collect: (parent, results) =>
      Effect.gen(function* () {
        // Exactly two children, so one page contains the whole report.
        const page = yield* results.page({ child: "count" })
        let total = 0

        for (const entry of page.entries) {
          if (entry._tag === "Completed") {
            total += entry.result
          }
        }

        yield* client`INSERT INTO stock_flow.totals (root_id, units)
          VALUES (${parent.context.jobId}, ${total})
          ON CONFLICT (root_id) DO NOTHING`.pipe(
          Effect.mapError(() => JobFailures.OutcomeUnknown())
        )
      })
  })

  const worker = yield* pg.worker(handlers, { queues: [{ queue: reports }, { queue: counts }] })
  // #endregion handlers

  return { pg, worker, report, reports, counts, request }
})

// #region run
export const run = Effect.gen(function* () {
  const { pg, worker, report, reports, counts, request } = yield* make
  const root = yield* request("stock-041")
  const inspect = pg.inspect(report, root.jobId)
  yield* worker.drain(reports, { maxJobs: 1 })
  const waiting = yield* inspect
  yield* worker.drain(counts, { maxJobs: 2 })
  const ready = yield* inspect
  yield* worker.drain(reports, { maxJobs: 1 })

  return { root, waiting, ready, final: yield* inspect }
})
// #endregion run

export const example = run.pipe(
  Effect.provide(PgClient.layerConfig({
    url: Config.Redacted("DATABASE_URL"),
    connectTimeout: Config.succeed("2 seconds"),
    startupParameters: Config.succeed({ statement_timeout: "2000", lock_timeout: "1000" })
  }))
)
