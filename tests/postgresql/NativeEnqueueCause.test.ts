// @effect-diagnostics unstableApiUsage:off
import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import {
  Cause,
  Context,
  DateTime,
  Duration,
  Effect,
  Exit,
  Option,
  Redacted,
  Schema,
  type Layer
} from "effect"
import * as Pg from "@effect/sql-pg/PgClient"
import { DrizzlePostgresClient } from "drizzle-orm/postgres/effect"
import * as SqlClient from "effect/sql/SqlClient"
import { ConnectionError, SqlError } from "effect/sql/SqlError"
import * as Job from "../../src/Job.js"
import { JobEnqueue, JobPersistenceError } from "../../src/JobEnqueue.js"
import * as Producer from "../../src/JobProducer.js"
import * as Queue from "../../src/JobQueue.js"
import * as Jobs from "../../src/postgresql/PostgreSqlJobs.js"
import * as Native from "../../src/postgresql/PostgreSqlNative.js"
import * as Tables from "../../src/postgresql/PostgreSqlSchema.js"
import {
  PostgreSqlApplication,
  PostgreSqlFailure
} from "../../src/postgresql/PostgreSqlTransaction.js"
import { dbTimeSql } from "../../src/postgresql/internal/Rows.js"
import { readQualificationResource } from "../qualification/Resource.mjs"

const resource = process.env.D6_RESOURCE_DIRECTORY
const configFile = process.env.OPERATORS_PG_CONFIG_FILE
const Connection = Schema.Struct({
  port: Schema.Int,
  user: Schema.String,
  password: Schema.String,
  database: Schema.String
})
const queue = Effect.runSync(Queue.make("cause"))
const job = Effect.runSync(Job.make({ name: "cause.write", payload: Schema.String }))
const producer = Effect.runSync(
  Producer.make("cause.produce").pipe(Producer.withSlot("write", job, { queue }))
)
const input = { operationId: "operation", slot: "write", payload: "value" } as const

describe.skipIf(resource === undefined || configFile === undefined)(
  "native enqueue commit knowledge on PostgreSQL",
  () => {
    it.each(["pg", "drizzle-postgres"] as const)(
      "%s: exercises the public producer paths",
      (driver) => {
        const owned = readQualificationResource(resource!)
        const connection = Schema.decodeUnknownSync(Connection)(
          JSON.parse(readFileSync(configFile!, "utf8"))
        )
        expect(connection.port).toBe(Number(owned.ports["5432/tcp"][0].HostPort))
        const address = new URL("postgresql://127.0.0.1")
        address.port = String(connection.port)
        address.username = connection.user
        address.password = connection.password
        address.pathname = `/${connection.database}`
        const config = { url: Redacted.make(address.href), maxConnections: 2 }
        const layer: Layer.Layer<SqlClient.SqlClient, SqlError> =
          driver === "pg" ? Pg.layer(config) : DrizzlePostgresClient.layer(config)
        return Effect.runPromise(
          Effect.gen(function* () {
            const client = yield* SqlClient.SqlClient
            expect(client.driver).toBe(driver)
            const bun = "bun" in process.versions ? process.versions.bun : undefined
            expect(bun ?? process.versions.node).toBe(bun ? "1.4.2" : "24.15.0")
            expect(bun ? "bun" : "node").toBe(process.env.PG_EXPECT_RUNTIME)
            expect(
              yield* client.unsafe(
                "SELECT current_setting('server_version_num') AS version"
              )
            ).toEqual([{ version: "160015" }])

            const schema = `enqueue_cause_${crypto.randomUUID().replaceAll("-", "")}`
            const mapping = Tables.tables({ schema })
            yield* Effect.acquireRelease(client.unsafe(`CREATE SCHEMA ${schema}`), () =>
              client.unsafe(`DROP SCHEMA ${schema} CASCADE`).pipe(Effect.orDie)
            )
            for (const statement of Tables.migration(mapping).split(";")) {
              if (statement.trim() !== "") {
                yield* client.unsafe(statement)
              }
            }

            const native = Native.make({ client, operationTimeout: Duration.seconds(2) })
            const jobsOptions = {
              ...mapping,
              operationResponseBudget: Duration.millis(100)
            }
            const jobs = yield* Jobs.make(jobsOptions).pipe(
              Effect.provideService(PostgreSqlApplication, native)
            )
            const active = Effect.serviceOption(client.transactionService)
            // A separate pool connection observes durable state even while the owner is active.
            const count = client.unsafe(
              `SELECT (SELECT count(*)::int FROM ${schema}.jobs) AS jobs,
                  (SELECT count(*)::int FROM ${schema}.job_payloads) AS payloads`
            )
            const empty = [{ jobs: 0, payloads: 0 }]
            const written = [{ jobs: 1, payloads: 1 }]

            for (const statement of Tables.repeatableMigration(mapping).split(";")) {
              if (statement.trim()) {
                yield* client.unsafe(statement)
              }
            }
            const scheduler = yield* Jobs.makeRepeatable(jobsOptions).pipe(
              Effect.provideService(PostgreSqlApplication, native)
            )
            const status = yield* scheduler.register(
              producer,
              {
                key: "daily",
                revision: 1,
                every: Duration.days(1),
                firstAt: DateTime.makeUnsafe(1)
              },
              { slot: "write", payload: "scheduled" }
            )
            const rejected = yield* client.withTransaction(
              Effect.flip(scheduler.cancel(status))
            )
            expect(rejected).toMatchObject({
              reason: "active-transaction",
              commitKnowledge: "NotCommitted"
            })
            yield* client.unsafe(
              `ALTER TABLE ${schema}.${Tables.repeatableTableName(mapping)} ADD CHECK (next_at=1)`
            )
            expect(yield* scheduler.tick({ limit: 1 })).toMatchObject([
              { _tag: "Failed", error: { commitKnowledge: "NotCommitted" } }
            ])
            // The real cursor UPDATE fails. Simulate losing the rollback reply too.
            const rollbackFailure = Cause.fail(
              new SqlError({
                reason: new ConnectionError({
                  cause: "lost rollback",
                  operation: "rollback"
                })
              })
            )
            const lostRollback = Native.make({
              client: {
                ...client,
                withTransaction: (body) =>
                  client
                    .withTransaction(body)
                    .pipe(
                      Effect.catchCause((cause) =>
                        Effect.failCause(Cause.combine(cause, rollbackFailure))
                      )
                    )
              },
              operationTimeout: Duration.seconds(2)
            })
            const uncertain = yield* Jobs.makeRepeatable(jobsOptions).pipe(
              Effect.provideService(PostgreSqlApplication, lostRollback)
            )
            expect(yield* uncertain.tick({ limit: 1 })).toMatchObject([
              { _tag: "Failed", error: { commitKnowledge: "Unknown" } }
            ])
            expect(yield* count).toEqual(empty)
            expect((yield* scheduler.cancel(status)).state).toBe("Cancelled")

            let calls = 0
            const rejectedCommit = yield* Effect.exit(
              jobs
                .withTransaction(() =>
                  Effect.gen(function* () {
                    calls++
                    expect((yield* producer.enqueue(input))._tag).toBe("Inserted")
                    // Catch a real statement rejection so the driver attempts COMMIT, which
                    // PostgreSQL acknowledges with the ROLLBACK command tag.
                    expect(
                      Exit.isFailure(yield* Effect.exit(client.unsafe("SELECT 1 / 0")))
                    ).toBe(true)
                  })
                )
                .pipe(Effect.withTracerEnabled(false))
            )
            expect
              .soft(rejectedCommit)
              .toEqual(
                Exit.fail(new PostgreSqlFailure({ commitKnowledge: "NotCommitted" }))
              )
            expect(calls).toBe(1)
            expect(yield* count).toEqual(empty)

            const outerFailure = new SqlError({
              reason: new ConnectionError({ cause: "caller-owned" })
            })
            const joined = yield* Effect.exit(
              client.withTransaction(
                Effect.gen(function* () {
                  const outer = Option.getOrThrow(yield* active)
                  const identity = client.unsafe(
                    "SELECT pg_backend_pid() AS pid, txid_current()::text AS xid"
                  )
                  const before = yield* identity
                  yield* jobs.withTransaction(() =>
                    Effect.gen(function* () {
                      expect(Option.getOrThrow(yield* active)).toBe(outer)
                      expect(yield* identity).toEqual(before)
                      expect((yield* producer.enqueue(input))._tag).toBe("Inserted")
                    })
                  )
                  expect(
                    yield* Effect.updateContext(
                      count,
                      (context: Context.Context<never>) =>
                        Context.omit(client.transactionService)(context)
                    )
                  ).toEqual(empty)
                  return yield* outerFailure
                })
              )
            )
            expect(joined).toEqual(Exit.fail(outerFailure))
            expect(yield* count).toEqual(empty)

            for (const timeout of ["adapter", "server"] as const) {
              const clockFailure = yield* Effect.exit(
                client.withTransaction(
                  Effect.gen(function* () {
                    if (timeout === "server") {
                      yield* client.unsafe("SET LOCAL statement_timeout = '25ms'")
                    }
                    const timed = Native.make({
                      client,
                      operationTimeout: Duration.millis(
                        timeout === "adapter" ? 50 : 2_000
                      )
                    })
                    const timedJobs = yield* Jobs.make(jobsOptions).pipe(
                      Effect.provideService(PostgreSqlApplication, timed)
                    )
                    const [connection] = Option.getOrThrow(yield* active)
                    const original = connection.execute
                    // Fault only the production clock statement, on the same connection.
                    const execute: typeof original = (sql, params, transform) => {
                      if (sql !== dbTimeSql) {
                        return original.call(connection, sql, params, transform)
                      }
                      return timeout === "adapter"
                        ? Effect.never
                        : original.call(
                            connection,
                            `${sql} FROM pg_sleep(1)`,
                            params,
                            transform
                          )
                    }
                    return yield* Effect.acquireUseRelease(
                      Effect.sync(() => Object.assign(connection, { execute })),
                      () =>
                        producer
                          .enqueue(input)
                          .pipe(Effect.provideService(JobEnqueue, timedJobs.producer)),
                      () =>
                        Effect.sync(() => {
                          Object.assign(connection, { execute: original })
                        })
                    )
                  })
                )
              )
              expect(Exit.isFailure(clockFailure)).toBe(true)
              if (Exit.isFailure(clockFailure)) {
                expect.soft(clockFailure.cause.reasons).toMatchObject([
                  {
                    _tag: "Fail",
                    error: new JobPersistenceError({
                      reason: "storage-failure",
                      commitKnowledge: "Unknown"
                    })
                  }
                ])
              }
              expect(yield* count).toEqual(empty)
            }

            let commitReplies = 0
            const lost = Native.make({
              client: {
                ...client,
                withTransaction: (body) =>
                  client.withTransaction(body).pipe(
                    Effect.flatMap(() => {
                      commitReplies++
                      return Effect.fail(
                        new SqlError({
                          reason: new ConnectionError({
                            cause: "private-lost-reply",
                            message: "private-lost-reply",
                            operation: "commit"
                          })
                        })
                      )
                    })
                  )
              },
              operationTimeout: Duration.seconds(2)
            })
            const lostJobs = yield* Jobs.make(jobsOptions).pipe(
              Effect.provideService(PostgreSqlApplication, lost)
            )
            const unknown = yield* Effect.exit(
              producer
                .enqueueStandalone(input)
                .pipe(Effect.provideService(JobEnqueue, lostJobs.producer))
            )
            expect(Exit.isFailure(unknown)).toBe(true)
            if (Exit.isFailure(unknown)) {
              expect(unknown.cause.reasons).toMatchObject([
                {
                  _tag: "Fail",
                  error: new JobPersistenceError({
                    reason: "storage-failure",
                    commitKnowledge: "Unknown"
                  })
                }
              ])
              expect(Cause.pretty(unknown.cause)).not.toContain("private-lost-reply")
            }
            expect(commitReplies).toBe(1)
            expect(yield* count).toEqual(written)
            expect(
              (yield* producer
                .enqueueStandalone(input)
                .pipe(Effect.provideService(JobEnqueue, jobs.producer)))._tag
            ).toBe("AlreadyPresent")
            expect(yield* count).toEqual(written)
            expect(
              (yield* producer
                .enqueueStandalone({ ...input, operationId: "acknowledged" })
                .pipe(Effect.provideService(JobEnqueue, jobs.producer)))._tag
            ).toBe("Inserted")
            expect(yield* count).toEqual([{ jobs: 2, payloads: 2 }])
          }).pipe(Effect.scoped, Effect.provide(layer))
        )
      },
      15_000
    )
  }
)
