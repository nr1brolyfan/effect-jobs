import * as PgClient from "@effect/sql-pg/PgClient"
import { DateTime, Duration, Effect, Schema } from "effect"
import * as Job from "effect-jobs/Job"
import * as Producer from "effect-jobs/JobProducer"
import * as Queue from "effect-jobs/JobQueue"
import * as Repeat from "effect-jobs/JobRepeat"
import * as PostgreSqlJobs from "effect-jobs/PostgreSqlJobs"
import * as PostgreSqlNative from "effect-jobs/PostgreSqlNative"
import * as PostgreSqlSchema from "effect-jobs/PostgreSqlSchema"
// The native SQL client is pinned to Effect 4.1.3 in the installed example checks.
// @effect-diagnostics unstableApiUsage:off

// #region postgres
// Apply once through the application's migration runner.
const mapping = PostgreSqlSchema.tables()
export const repeatSql = PostgreSqlSchema.repeatableMigration(mapping)

export const makeScheduler = Effect.gen(function* () {
  const client = yield* PgClient.PgClient

  const application = PostgreSqlNative.layer({
    client,
    operationTimeout: Duration.seconds(2)
  })

  return yield* PostgreSqlJobs.makeRepeatable({
    ...mapping,
    operationResponseBudget: Duration.millis(100)
  }).pipe(Effect.provide(application))
})
// #endregion postgres

// #region registration
export const register = (scheduler: Repeat.Service) =>
  Effect.gen(function* () {
    const queue = yield* Queue.make("inventory")

    const refresh = yield* Job.make({
      name: "stock.refresh",
      payload: Schema.Struct({ warehouse: Schema.String })
    })

    const stock = yield* Producer.make("stock.check").pipe(Producer.withSlot("refresh", refresh, { queue }))

    yield* scheduler.register(
      stock,
      {
        key: "stock.west",
        revision: 1,
        every: Duration.minutes(15),
        firstAt: DateTime.makeUnsafe("2026-01-01T00:00:00Z")
      },
      { slot: "refresh", payload: { warehouse: "west" } }
    )

    yield* scheduler.register(
      stock,
      { key: "stock.east", revision: 1, cron: "0 9 * * 1-5", timeZone: "Europe/Warsaw" },
      { slot: "refresh", payload: { warehouse: "east" } }
    )
  })
// #endregion registration

// #region sweep
export const sweep = (scheduler: Repeat.Service) =>
  Effect.gen(function* () {
    const outcomes = yield* scheduler.tick({ limit: 10 })

    for (const outcome of outcomes) {
      if (outcome._tag === "Failed") {
        yield* Effect.logWarning("Schedule publication failed", {
          reason: outcome.error.reason,
          commitKnowledge: outcome.error.commitKnowledge
        })
      }
    }

    return outcomes
  })
// #endregion sweep

// #region cancel
export const stopEast = (scheduler: Repeat.Service) =>
  Effect.gen(function* () {
    const current = yield* scheduler.inspect("stock.east")

    if (current?.revision === 1 && current.state === "Active") {
      yield* scheduler.cancel(current)
    }

    return yield* scheduler.inspect("stock.east")
  })
// #endregion cancel

// #region vps
// Run as a supervised service with the application's scoped PgClient Layer.
export const schedulerProcess = Effect.gen(function* () {
  const scheduler = yield* makeScheduler

  return yield* Repeat.run({ limit: 10, idlePoll: Duration.seconds(5) }).pipe(
    Effect.provideService(Repeat.JobRepeat, scheduler)
  )
})
// #endregion vps
