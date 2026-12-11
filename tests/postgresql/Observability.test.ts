import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { Cause, DateTime, Duration, Effect, Exit, Metric, Schema } from "effect"
import { Pool } from "pg"
import { it } from "vitest"
import { readQualificationResource } from "../qualification/Resource.mjs"
import * as App from "../qualification/d6-pg/ApplicationTransactions.js"
import * as Adapter from "./Adapter.js"
import * as Jobs from "../../src/postgresql/PostgreSqlJobs.js"
import * as Tables from "../../src/postgresql/PostgreSqlSchema.js"
import * as Job from "../../src/Job.js"
import * as Policy from "../../src/JobPolicy.js"
import * as Producer from "../../src/JobProducer.js"
import * as Queue from "../../src/JobQueue.js"
import { JobFinalizations } from "../../src/JobLifecycle.js"
import { JobStoreProtocolError } from "../../src/JobStore.js"
import {
  PostgreSqlApplication,
  PostgreSqlFailure
} from "../../src/postgresql/PostgreSqlTransaction.js"

const directory = process.env.D6_RESOURCE_DIRECTORY
it.skipIf(!directory)(
  "real PG bounded health, actual confirmed state and cleanup visibility",
  async () => {
    const ownership = readQualificationResource(directory!)
    const env = Object.fromEntries(
      readFileSync(`${directory}/postgres.env`, "utf8")
        .trim()
        .split("\n")
        .map((line) => {
          const i = line.indexOf("=")
          return [line.slice(0, i), line.slice(i + 1)]
        })
    )
    const pool = new Pool({
      host: "127.0.0.1",
      port: Number(ownership.ports["5432/tcp"][0].HostPort),
      database: env.POSTGRES_DB,
      user: env.POSTGRES_USER,
      password: env.POSTGRES_PASSWORD,
      max: 2,
      connectionTimeoutMillis: 500,
      query_timeout: 3000,
      statement_timeout: 2000
    })
    const mapping = Tables.tables({ schema: "observability_fixture" })
    const relations = Tables.relations(mapping)
    let created = false
    try {
      await pool.query("CREATE SCHEMA observability_fixture")
      created = true
      await pool.query(Tables.migration(mapping))
      const queue = Effect.runSync(Queue.make("observability"))
      const job = Effect.runSync(Job.make({ name: "supported", payload: Schema.String }))
      const unsupported = Effect.runSync(
        Job.make({ name: "unsupported", payload: Schema.String })
      )
      const catalog = { queue: queue.name, name: job.name, version: job.version }
      const producer = Effect.runSync(
        Producer.make("observability").pipe(Producer.withSlot("run", job, { queue }))
      )
      const unsupportedProducer = Effect.runSync(
        Producer.make("observability").pipe(
          Producer.withSlot("run", unsupported, { queue })
        )
      )
      const source = App.source(pool)
      const adapter = Adapter.make(source)
      await Effect.runPromise(
        Effect.gen(function* () {
          const jobs = yield* Jobs.make({
            ...mapping,
            operationResponseBudget: Duration.millis(100)
          }).pipe(Effect.provideService(PostgreSqlApplication, adapter))
          const policy = yield* Policy.make({ completedRetention: Duration.millis(1) })
          const input = (id: string) => ({
            payload: "SYNTHETIC_PRIVATE_PAYLOAD",
            operationId: id,
            slot: "run" as const,
            availableAt: DateTime.makeUnsafe(1000),
            policy
          })
          for (const id of ["one", "two", "three"]) {
            yield* jobs.withTransaction((tx) =>
              producer.enqueueInTransaction(tx, input(id))
            )
          }
          yield* jobs.withTransaction((tx) =>
            unsupportedProducer.enqueueInTransaction(tx, input("unsupported"))
          )
          const health = yield* jobs.health.sample({
            queue: queue.name,
            supportedCatalog: [catalog],
            limit: 1
          })
          assert.deepEqual(health.supported, {
            count: 1,
            saturated: true,
            oldestAt: 1000
          })
          assert.deepEqual(health.unsupported, {
            count: 1,
            saturated: false,
            oldestAt: 1000
          })
          assert.deepEqual(health.expired, { count: 0, saturated: false, oldestAt: null })
          const claim = yield* jobs.store.claim({
            queue: queue.name,
            supportedCatalog: [catalog],
            leaseToken: globalThis.crypto.randomUUID()
          })
          assert.equal(claim._tag, "Claimed")
          if (claim._tag !== "Claimed") {
            throw new Error("claim oracle")
          }
          const result = yield* jobs.store.finalize({
            before: claim.claim.snapshot,
            ownership: claim.claim.ownership,
            finalization: JobFinalizations.Complete()
          })
          assert.equal(result._tag, "Applied")
          const jobId = claim.claim.ownership.jobId
          // Verify the real finalization scheduled cleanup, then age the fixture.
          const aged = yield* Effect.promise(() =>
            pool.query(
              `UPDATE ${relations.jobs} SET completed_at=1000, cleanup_at=1001
               WHERE id=$1 AND cleanup_at=completed_at+1 RETURNING id`,
              [jobId]
            )
          )
          assert.deepEqual(aged.rows, [{ id: jobId }])
          const request = {
            queue: queue.name,
            supportedCatalog: [catalog],
            limit: 500
          }
          const exact = yield* jobs.health.sample(request)
          assert.equal(exact.supported.count, 2)
          assert.equal(exact.supported.saturated, false)
          assert.deepEqual(exact.cleanup, {
            count: 1,
            saturated: false,
            oldestAt: 1001
          })
          const metrics = yield* Metric.snapshot
          const transitions = metrics.filter(
            (metric) => metric.id === "effect_jobs_transition_total"
          )
          assert.equal(transitions.length, 1)
          assert.equal(transitions[0]!.attributes?.["jobs.state"], "Completed")
          assert.equal(
            transitions[0]!.type === "Counter" && transitions[0]!.state.count,
            1
          )
          const healthMetrics = Metric.snapshot.pipe(
            Effect.map((snapshot) =>
              snapshot.filter((metric) => metric.id.startsWith("effect_jobs_health_"))
            )
          )
          const lastHealthy = yield* healthMetrics
          assert.equal(lastHealthy.length, 13)
          const sampleTime = lastHealthy.find(
            (metric) => metric.id === "effect_jobs_health_sample_time_seconds"
          )
          assert.equal(
            sampleTime?.type === "Gauge" && sampleTime.state.value,
            exact.sampledAt / 1000
          )
          const cleanupDepth = lastHealthy.find(
            (metric) =>
              metric.id === "effect_jobs_health_rows" &&
              metric.attributes?.["jobs.backlog"] === "cleanup"
          )
          assert.equal(cleanupDepth?.type === "Gauge" && cleanupDepth.state.value, 1)
          const borrows = source.counters.borrows
          const statements = source.counters.sql.length
          const invalid = yield* jobs.health
            .sample({ ...request, limit: 501 })
            .pipe(Effect.exit)
          assert.ok(Exit.isFailure(invalid))
          assert.equal(invalid.cause.reasons.length, 1)
          const [invalidReason] = invalid.cause.reasons
          assert.ok(invalidReason && Cause.isFailReason(invalidReason))
          assert.ok(invalidReason.error instanceof JobStoreProtocolError)
          assert.equal(invalidReason.error.reason, "invalid-input")
          assert.equal(source.counters.borrows, borrows)
          assert.equal(source.counters.sql.length, statements)
          assert.deepEqual(yield* healthMetrics, lastHealthy)

          // Fail the last real sample query after the three other buckets were read.
          yield* Effect.promise(() =>
            pool.query(
              `ALTER TABLE ${relations.jobs} RENAME COLUMN cleanup_at TO hidden_cleanup_at`
            )
          )
          const failed = yield* jobs.health
            .sample(request)
            .pipe(
              Effect.exit,
              Effect.ensuring(
                Effect.promise(() =>
                  pool.query(
                    `ALTER TABLE ${relations.jobs} RENAME COLUMN hidden_cleanup_at TO cleanup_at`
                  )
                )
              )
            )
          assert.ok(Exit.isFailure(failed))
          assert.equal(failed.cause.reasons.length, 1)
          const [failedReason] = failed.cause.reasons
          assert.ok(failedReason && Cause.isFailReason(failedReason))
          assert.ok(failedReason.error instanceof PostgreSqlFailure)
          assert.equal(failedReason.error.commitKnowledge, "NotCommitted")
          assert.deepEqual(
            source.counters.sql
              .slice(statements)
              .filter((sql) => sql.includes(" AS oldest_at"))
              .map((sql) => sql.split(" AS oldest_at")[0]),
            [
              "SELECT available_at",
              "SELECT available_at",
              "SELECT lease_expires_at",
              "SELECT cleanup_at"
            ]
          )
          assert.deepEqual(yield* healthMetrics, lastHealthy)

          assert.equal(yield* jobs.cleanup.cleanup(1), 1)
          const durable = yield* Effect.promise(() =>
            pool.query(`SELECT id FROM ${relations.jobs} WHERE id=$1`, [jobId])
          )
          assert.deepEqual(durable.rows, [])
          const after = yield* jobs.health.sample(request)
          assert.deepEqual(after.cleanup, { count: 0, saturated: false, oldestAt: null })
          const maintenance = (yield* Metric.snapshot).filter(
            (metric) => metric.id === "effect_jobs_maintenance_rows_total"
          )
          assert.equal(maintenance.length, 1)
          assert.deepEqual(maintenance[0]!.attributes, { "jobs.operation": "cleanup" })
          assert.equal(
            maintenance[0]!.type === "Counter" && maintenance[0]!.state.count,
            1
          )
        }).pipe(Effect.provideService(Metric.MetricRegistry, new Map()))
      )
    } finally {
      if (created) {
        await pool.query("DROP SCHEMA observability_fixture CASCADE")
      }
      await pool.end()
    }
  }
)
