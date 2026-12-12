// The real mixed fixture uses the pinned Effect SQL client.
// @effect-diagnostics unstableApiUsage:off
import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { readFileSync } from "node:fs"
import * as Pg from "@effect/sql-pg/PgClient"
import {
  Cause,
  DateTime,
  Duration,
  Effect,
  Exit,
  Metric,
  Option,
  Redacted,
  Schema,
  Tracer
} from "effect"
import { CurrentTransformer } from "effect/sql/Statement"
import { isSqlError } from "effect/sql/SqlError"
import { Pool } from "pg"
import { it } from "vitest"
import { readQualificationResource } from "../qualification/Resource.mjs"
import * as App from "../qualification/d6-pg/ApplicationTransactions.js"
import * as Adapter from "./Adapter.js"
import * as Jobs from "../../src/postgresql/PostgreSqlJobs.js"
import * as Flow from "../../src/postgresql/PostgreSqlFlow.js"
import * as Mixed from "../../src/postgresql/PostgreSqlMixed.js"
import * as Tables from "../../src/postgresql/PostgreSqlSchema.js"
import * as FlowSchema from "../../src/postgresql/internal/FlowSchema.js"
import * as MixedNative from "../../src/postgresql/internal/MixedNative.js"
import * as Job from "../../src/Job.js"
import * as Policy from "../../src/JobPolicy.js"
import * as Producer from "../../src/JobProducer.js"
import * as Queue from "../../src/JobQueue.js"
import { JobFinalizations } from "../../src/JobLifecycle.js"
import { JobStoreProtocolError } from "../../src/JobStore.js"
import {
  PostgreSqlApplication,
  PostgreSqlFailure,
  PostgreSqlInvalidHandle
} from "../../src/postgresql/PostgreSqlTransaction.js"

const directory = process.env.D6_RESOURCE_DIRECTORY

const fixturePool = (directory: string) => {
  const ownership = readQualificationResource(directory)
  const env = Object.fromEntries(
    readFileSync(`${directory}/postgres.env`, "utf8")
      .trim()
      .split("\n")
      .map((line) => {
        const i = line.indexOf("=")
        return [line.slice(0, i), line.slice(i + 1)]
      })
  )
  return new Pool({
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
}

const pgLayer = (
  pool: Pool,
  username = pool.options.user,
  password = pool.options.password
) => {
  const { host, port, database } = pool.options
  assert(host && port && database && username && typeof password === "string")
  return Pg.layer({
    host,
    port,
    database,
    username,
    password: Redacted.make(password),
    maxConnections: 1,
    connectTimeout: "2 seconds",
    startupParameters: { statement_timeout: "2000" }
  })
}

const captureSpans = () => {
  const spans: Tracer.NativeSpan[] = []
  const tracer = Tracer.make({
    span(options) {
      const span = new Tracer.NativeSpan(options)
      spans.push(span)
      return span
    }
  })
  return { spans, tracer }
}

const assertNotCommitted = <A, E>(exit: Exit.Exit<A, E>) => {
  assert(Exit.isFailure(exit))
  assert.equal(exit.cause.reasons.length, 1)
  const [reason] = exit.cause.reasons
  assert(
    reason && Cause.isFailReason(reason) && reason.error instanceof PostgreSqlFailure
  )
  assert.equal(reason.error.commitKnowledge, "NotCommitted")
}

it.skipIf(!directory)(
  "real PG bounded health, actual confirmed state and cleanup visibility",
  async () => {
    const pool = fixturePool(directory!)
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

it.skipIf(!directory)(
  "real PG mixed claim observation protects only the owned SQL span",
  async () => {
    const pool = fixturePool(directory!)
    const { spans, tracer } = captureSpans()
    const privateValue = "SYNTHETIC_PRIVATE_SQL_VALUE"
    const read = "SELECT $1::text AS private_value"
    const invalid = "SELECT $1::integer"
    const defect = new Error("SYNTHETIC_TRANSFORMER_DEFECT")
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const client = yield* Pg.PgClient
          const adapter = MixedNative.make({
            client,
            operationTimeout: Duration.seconds(2)
          })
          assert.deepEqual(yield* adapter.readClaimObservation(read, [privateValue]), [
            { private_value: privateValue }
          ])
          assertNotCommitted(
            yield* Effect.exit(adapter.readClaimObservation(invalid, [privateValue]))
          )
          const mixedCause = Cause.combine(Cause.die(defect), Cause.interrupt(123))
          const transformed = yield* adapter
            .readClaimObservation(read, [privateValue])
            .pipe(
              Effect.provideService(CurrentTransformer, () =>
                Effect.failCause(mixedCause).pipe(
                  Effect.withSpan("fixture.transformer", { kind: "client" })
                )
              ),
              Effect.exit
            )
          assert(Exit.isFailure(transformed))
          assert.equal(transformed.cause.reasons.length, 2)
          const [die, interrupt] = transformed.cause.reasons
          assert(die && Cause.isDieReason(die) && die.defect === defect)
          assert(
            interrupt && Cause.isInterruptReason(interrupt) && interrupt.fiberId === 123
          )

          const refused = yield* client.withTransaction(
            Effect.exit(adapter.readClaimObservation(read, [privateValue]))
          )
          assert(Exit.isFailure(refused))
          assert.equal(refused.cause.reasons.length, 1)
          const [failure] = refused.cause.reasons
          assert(
            failure &&
              Cause.isFailReason(failure) &&
              failure.error instanceof PostgreSqlInvalidHandle
          )
          assert.equal(failure.error.reason, "active-transaction")

          const caller = yield* client
            .unsafe(invalid, [privateValue])
            .withoutTransform.pipe(Effect.withSpan("fixture.caller"), Effect.exit)
          assert(Exit.isFailure(caller))
          const callerSpans = spans.filter(
            (span) =>
              span.name === "fixture.caller" ||
              (Option.isSome(span.parent) &&
                span.parent.value._tag === "Span" &&
                span.parent.value.name === "fixture.caller")
          )
          assert.equal(callerSpans.length, 2)
          const [rawFailure] = caller.cause.reasons
          assert(
            rawFailure && Cause.isFailReason(rawFailure) && isSqlError(rawFailure.error)
          )
          assert.match(
            String(rawFailure.error.reason.cause),
            /SYNTHETIC_PRIVATE_SQL_VALUE/
          )
          for (const span of callerSpans) {
            assert(span.status._tag === "Ended" && Exit.isFailure(span.status.exit))
            assert.equal(span.status.exit.cause.reasons.length, 1)
            const [reason] = span.status.exit.cause.reasons
            assert(reason && Cause.isFailReason(reason))
            assert.equal(reason.error, rawFailure.error)
          }
        }).pipe(
          Effect.withSpan("fixture.reads"),
          Effect.withTracer(tracer),
          Effect.provide(pgLayer(pool))
        )
      )
      const owned = spans.filter(
        (span) =>
          span.kind === "client" &&
          span.name !== "fixture.transformer" &&
          Option.isSome(span.parent) &&
          span.parent.value._tag === "Span" &&
          span.parent.value.name === "fixture.reads"
      )
      assert.equal(owned.length, 3, "all owned statement spans are retained")
      assert.deepEqual(
        owned.map((span) => span.attributes.get("db.query.text")),
        [read, invalid, undefined]
      )
      const [success, failure, mixed] = owned
      assert(
        failure?.status._tag === "Ended" && Exit.isSuccess(failure.status.exit),
        "owned PostgreSQL failure must not reach host span end"
      )
      assert.equal(failure.status.exit.value, undefined)
      assert.deepEqual(success?.status._tag === "Ended" && success.status.exit, Exit.void)
      assert.deepEqual(mixed?.status._tag === "Ended" && mixed.status.exit, Exit.void)
      const transformer = spans.find((span) => span.name === "fixture.transformer")
      assert(
        transformer?.status._tag === "Ended" && Exit.isFailure(transformer.status.exit),
        "the caller-supplied transformer keeps its own span exit"
      )
      const [reason, interrupt] = transformer.status.exit.cause.reasons
      assert(reason && Cause.isDieReason(reason) && reason.defect === defect)
      assert(interrupt && Cause.isInterruptReason(interrupt) && interrupt.fiberId === 123)
    } finally {
      await pool.end()
    }
  }
)

it.skipIf(!directory)(
  "real PG mixed readiness checks the runtime login and live ACLs",
  async () => {
    const pool = fixturePool(directory!)
    const suffix = randomBytes(6).toString("hex")
    const mapping = Tables.tables({ schema: `observability_mixed_acl_${suffix}` })
    const { jobs, members } = FlowSchema.relations(mapping)
    const runtime = `observability_mixed_runtime_${suffix}`
    const legacy = `observability_mixed_legacy_${suffix}`
    const password = randomBytes(24).toString("hex")
    const boot = (username: string) =>
      Effect.runPromiseExit(
        Effect.gen(function* () {
          const client = yield* Pg.PgClient
          return yield* Mixed.make({
            ...mapping,
            client,
            runtimeRole: runtime,
            legacyRoles: [legacy],
            operationTimeout: Duration.seconds(2),
            operationResponseBudget: Duration.millis(250)
          })
        }).pipe(Effect.provide(pgLayer(pool, username, password)))
      )
    const assertCheck = async (
      username: string,
      check: "runtime-role" | "legacy-role"
    ) => {
      const exit = await boot(username)
      assert(Exit.isFailure(exit))
      assert.equal(exit.cause.reasons.length, 1)
      const [reason] = exit.cause.reasons
      assert(
        reason &&
          Cause.isFailReason(reason) &&
          reason.error instanceof Mixed.MixedReadinessError
      )
      assert.equal(reason.error.check, check)
    }
    try {
      await pool.query(`CREATE SCHEMA "${mapping.schema}"`)
      await pool.query(Mixed.migration(mapping))
      await pool.query(
        `CREATE ROLE ${runtime} LOGIN NOINHERIT PASSWORD '${password}';
       CREATE ROLE ${legacy} LOGIN NOINHERIT PASSWORD '${password}';
       GRANT USAGE ON SCHEMA "${mapping.schema}" TO ${runtime};
       GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA "${mapping.schema}" TO ${runtime}`
      )
      assert(Exit.isSuccess(await boot(runtime)))
      await assertCheck(legacy, "runtime-role")
      const legacyPool = new Pool({ ...pool.options, user: legacy, password, max: 1 })
      try {
        await assert.rejects(legacyPool.query(`SELECT id FROM ${jobs}`), {
          code: "42501"
        })
      } finally {
        await legacyPool.end()
      }

      const controls = [
        {
          grant: `REVOKE UPDATE ON ${members} FROM ${runtime}`,
          restore: `GRANT UPDATE ON ${members} TO ${runtime}`,
          check: "runtime-role"
        },
        {
          grant: `GRANT SET ON PARAMETER session_replication_role TO ${runtime}`,
          restore: `REVOKE SET ON PARAMETER session_replication_role FROM ${runtime}`,
          check: "runtime-role"
        },
        {
          grant: `GRANT UPDATE (state) ON ${jobs} TO ${legacy}`,
          restore: `REVOKE UPDATE (state) ON ${jobs} FROM ${legacy}`,
          check: "legacy-role"
        },
        {
          grant: `GRANT ${runtime} TO ${legacy} WITH SET TRUE`,
          restore: `REVOKE ${runtime} FROM ${legacy}`,
          check: "legacy-role"
        }
      ] as const
      for (const control of controls) {
        await pool.query(control.grant)
        try {
          await assertCheck(runtime, control.check)
        } finally {
          await pool.query(control.restore)
        }
        assert(Exit.isSuccess(await boot(runtime)))
      }
    } finally {
      try {
        await pool.query(
          `DROP SCHEMA IF EXISTS "${mapping.schema}" CASCADE;
         DROP ROLE IF EXISTS ${legacy}, ${runtime}`
        )
      } finally {
        await pool.end()
      }
    }
  },
  15_000
)

it.skipIf(!directory)(
  "real PG flow cleanup signals count only acknowledged root deletions",
  async () => {
    const pool = fixturePool(directory!)
    const mapping = Tables.tables({ schema: "observability_flow_cleanup" })
    const { jobs, roots, members } = FlowSchema.relations(mapping)
    const { spans, tracer } = captureSpans()
    const hold = `"${mapping.schema}".receipt_hold`
    const source = App.source(pool)
    let fault: App.CommitFault
    const adapter = Adapter.make(source, () => fault)
    let created = false
    try {
      await pool.query(`CREATE SCHEMA "${mapping.schema}"`)
      created = true
      await pool.query(Tables.migration(mapping))
      await pool.query(Flow.migration(mapping))
      const policy = Effect.runSync(
        Policy.make({ completedRetention: Duration.millis(1) })
      )
      const stored = Schema.encodeSync(Policy.PersistedJobPolicy)(policy)
      await pool.query(
        `INSERT INTO ${jobs}
         (id,operation,operation_id,slot,queue,kind,version,policy,state,available_at,updated_at,completed_at,cleanup_at)
       SELECT id,'report.cleanup',id,'run','reports','report',1,$1,'Completed',1,1,1,2
       FROM unnest(ARRAY['root-ack','root-lost','child-a','child-b']) AS ids(id)`,
        [JSON.stringify(stored)]
      )
      await pool.query(
        `INSERT INTO ${roots} (parent_job_id,join_policy,phase,publication_id,reconcile_until)
       SELECT id,'allSettled','Collect',gen_random_uuid(),0 FROM ${jobs} WHERE id LIKE 'root-%';
       INSERT INTO ${members} (parent_job_id,child_job_id,alias,child_key,ordinal,outcome,result_required)
       VALUES ('root-ack','child-a','report','a',0,'Completed',false),
              ('root-ack','child-b','report','b',1,'Completed',false);
       CREATE TABLE ${hold} (id text REFERENCES ${jobs}(id) ON DELETE RESTRICT);
       INSERT INTO ${hold} VALUES ('root-ack')`
      )
      const readDurable = Effect.promise(async () => ({
        jobs: (await pool.query(`SELECT id FROM ${jobs} ORDER BY id`)).rows.map(
          (row) => row.id
        ),
        members: (
          await pool.query(`SELECT child_job_id FROM ${members} ORDER BY ordinal`)
        ).rows.map((row) => row.child_job_id)
      }))
      const allRows = {
        jobs: ["child-a", "child-b", "root-ack", "root-lost"],
        members: ["child-a", "child-b"]
      }
      await Effect.runPromise(
        Effect.gen(function* () {
          const flow = yield* Flow.make({
            ...mapping,
            operationResponseBudget: Duration.millis(250)
          }).pipe(Effect.provideService(PostgreSqlApplication, adapter))
          const cleanup = flow.cleanupFlows({ roots: 1, memberships: 2 })
          const counted = Metric.snapshot.pipe(
            Effect.map((metrics) =>
              metrics
                .filter((metric) => metric.id === "effect_jobs_maintenance_rows_total")
                .map((metric) => ({
                  attributes: metric.attributes,
                  count: metric.type === "Counter" && metric.state.count
                }))
            )
          )
          assertNotCommitted(yield* Effect.exit(cleanup))
          assert.deepEqual(yield* readDurable, allRows)
          assert.deepEqual(yield* counted, [])
          yield* Effect.promise(() => pool.query(`DELETE FROM ${hold}`))
          assert.deepEqual(yield* cleanup, { rootsDeleted: 1, membershipsDeleted: 2 })
          assert.deepEqual(yield* readDurable, {
            jobs: ["child-a", "child-b", "root-lost"],
            members: []
          })
          const confirmed = [{ attributes: { "jobs.operation": "cleanup" }, count: 1 }]
          assert.deepEqual(
            yield* counted,
            confirmed,
            "count only the acknowledged root job"
          )

          fault = "after-durable"
          const lost = yield* Effect.exit(cleanup)
          assert(Exit.isFailure(lost))
          assert.equal(lost.cause.reasons.length, 1)
          const [reason] = lost.cause.reasons
          assert(
            reason &&
              Cause.isFailReason(reason) &&
              reason.error instanceof PostgreSqlFailure
          )
          assert.equal(reason.error.commitKnowledge, "Unknown")
          assert.deepEqual(yield* readDurable, {
            jobs: ["child-a", "child-b"],
            members: []
          })
          assert.deepEqual(
            yield* counted,
            confirmed,
            "lost acknowledgement must not increase the count"
          )

          fault = undefined
          assert.deepEqual(yield* cleanup, { rootsDeleted: 0, membershipsDeleted: 0 })
          assert.deepEqual(yield* counted, confirmed)
        }).pipe(
          Effect.provideService(Metric.MetricRegistry, new Map()),
          Effect.provideService(Metric.CurrentMetricAttributes, {
            request: "SYNTHETIC_REQUEST"
          }),
          Effect.withTracer(tracer)
        )
      )
      const cleanupSpans = spans.filter((span) => span.name === "effect-jobs.cleanup")
      assert.deepEqual(
        cleanupSpans.map((span) => span.attributes.get("jobs.outcome")),
        ["failure", "success", "unknown", "success"],
        "cleanup spans use the existing committed operation vocabulary"
      )
      for (const span of cleanupSpans) {
        assert.equal(span.attributes.get("jobs.phase"), "committed")
        assert.deepEqual(span.status._tag === "Ended" && span.status.exit, Exit.void)
      }
    } finally {
      try {
        if (created) {
          await pool.query(`DROP SCHEMA "${mapping.schema}" CASCADE`)
        }
      } finally {
        await pool.end()
      }
    }
  }
)
