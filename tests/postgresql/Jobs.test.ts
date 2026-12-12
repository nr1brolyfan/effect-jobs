import * as JobApi from "../../src/JobApi.js"
import * as FailureCodes from "../../src/FailureCode.js"
import { readFileSync, writeFileSync } from "node:fs"
import { randomBytes, randomUUID } from "node:crypto"
import {
  Cause,
  DateTime,
  Effect,
  Exit,
  Duration,
  Schema,
  Deferred,
  Fiber,
  Option,
  Layer,
  Logger,
  Scope,
  Tracer
} from "effect"
import type { PoolConfig } from "pg"
import { Pool } from "../qualification/d6-pg/PgDriver.js"
import { beforeAll, afterAll, describe, expect, test } from "vitest"
import * as Job from "../../src/Job.js"
import * as Queue from "../../src/JobQueue.js"
import * as Producer from "../../src/JobProducer.js"
import * as Policy from "../../src/JobPolicy.js"
import * as Retry from "../../src/JobRetryPolicy.js"
import * as Lifecycle from "../../src/JobLifecycle.js"
import * as Jobs from "../../src/postgresql/PostgreSqlJobs.js"
import * as Tables from "../../src/postgresql/PostgreSqlSchema.js"
import {
  PostgreSqlApplication,
  PostgreSqlFailure,
  PostgreSqlInvalidHandle
} from "../../src/postgresql/PostgreSqlTransaction.js"
import type {
  ApplicationAdapter,
  PostgreSqlError
} from "../../src/postgresql/PostgreSqlTransaction.js"
import * as Payload from "../../src/JobPayload.js"
import * as Worker from "../../src/JobWorker.js"
import * as Storage from "../../src/JobStorage.js"
import * as Schedule from "../../src/JobSchedule.js"
import * as Polling from "../../src/JobPolling.js"
import { JobFailures, type JobFailure } from "../../src/JobFailure.js"
import type { HandlerInput, EnqueueResult } from "../../src/JobContract.js"
import { readQualificationResource } from "../qualification/Resource.mjs"
import type { ClaimedJob } from "../../src/JobStore.js"
import type { JobsTransaction, JobEnqueueError } from "../../src/JobTransaction.js"
import * as App from "../qualification/d6-pg/ApplicationTransactions.js"
import * as Adapter from "./Adapter.js"
import { createRequire } from "node:module"
import { JobEnqueue } from "../../src/JobEnqueue.js"
import type { JobPersistenceError } from "../../src/JobEnqueue.js"
import * as Group from "../../src/JobGroup.js"
import { verifyClaimReserve } from "../contracts/ClaimReserve.js"

const directory = process.env.D6_RESOURCE_DIRECTORY
const queue = Effect.runSync(Queue.make("billing"))
const definition = Effect.runSync(
  Job.make({
    name: "invoice.generate",
    version: 1,
    payload: Schema.Struct({ invoiceId: Schema.String })
  })
)
const catalog = { queue: queue.name, name: definition.name, version: definition.version }
const workerGroup = Effect.runSync(Group.make("jobs-fixture", { generate: definition }))
const policy = Effect.runSync(
  Policy.make({
    completedRetention: Duration.millis(1),
    deadRetention: Duration.millis(1)
  })
)
const makeProducer = (configured = policy) =>
  Effect.runSync(
    Producer.make("billing.issue").pipe(
      Producer.withSlot("generate", definition, { queue, policy: configured })
    )
  )
const producer = makeProducer()
const input = (id: string, value = id, availableAt?: number) => ({
  operationId: id,
  slot: "generate" as const,
  payload: { invoiceId: value },
  ...(availableAt === undefined ? {} : { availableAt: DateTime.makeUnsafe(availableAt) })
})
const mapping = Tables.tables({
  schema: "jobs_fixture",
  jobsTable: "tasks",
  payloadsTable: "task_artifacts"
})
const request = (token = randomUUID()) => ({
  queue: "billing",
  supportedCatalog: [catalog],
  leaseToken: token
})

describe.skipIf(directory === undefined)("production PostgreSQL jobs", () => {
  let admin: Pool
  let pool: Pool
  let observer: Pool
  let source: App.Source
  let adapter: Adapter.FixtureAdapter
  let jobs: Jobs.Service
  let schemaCreated = false
  let roleCreated = false
  let tempRemoved = false
  let version = ""
  const boundaries: Array<{
    operation: string
    expiry: number
    dbNow: number
    delta: number
  }> = []
  const role = "jobs_fixture_runtime"
  const make = (integration: ApplicationAdapter) =>
    Effect.runPromise(
      Jobs.make({ ...mapping, operationResponseBudget: Duration.millis(100) }).pipe(
        Effect.provideService(PostgreSqlApplication, integration)
      )
    )
  beforeAll(async () => {
    const env = Object.fromEntries(
      readFileSync(`${directory}/postgres.env`, "utf8")
        .split("\n")
        .filter((s) => s.includes("="))
        .map((s) => {
          const i = s.indexOf("=")
          return [s.slice(0, i), s.slice(i + 1)]
        })
    )
    const ownership = readQualificationResource(`${directory}`)
    expect(new Date().getTime()).toBeLessThan(Date.parse(ownership.deadline) - 60000)
    expect(env.POSTGRES_DB).toBe("effect_jobs_d6")
    const config: PoolConfig = {
      host: "127.0.0.1",
      port: Number(ownership.ports["5432/tcp"][0].HostPort),
      user: env.POSTGRES_USER,
      password: env.POSTGRES_PASSWORD,
      database: env.POSTGRES_DB,
      max: 4,
      connectionTimeoutMillis: 500,
      statement_timeout: 2000,
      query_timeout: 3000,
      idleTimeoutMillis: 1000
    }
    admin = new Pool(config)
    version = (await admin.query("SHOW server_version")).rows[0].server_version
    const secret = randomBytes(24).toString("hex")
    await admin.query(
      `CREATE ROLE ${role} LOGIN PASSWORD '${secret}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS`
    )
    roleCreated = true
    const granted = (
      await admin.query(
        `SELECT EXISTS (SELECT 1 FROM pg_database d,LATERAL aclexplode(COALESCE(d.datacl,acldefault('d',d.datdba))) a WHERE d.datname=current_database() AND a.grantee=0 AND a.privilege_type='TEMPORARY') AS granted`
      )
    ).rows[0].granted
    if (granted) {
      await admin.query("REVOKE TEMPORARY ON DATABASE effect_jobs_d6 FROM PUBLIC")
      tempRemoved = true
    }
    await admin.query("CREATE SCHEMA jobs_fixture")
    schemaCreated = true
    await admin.query(Tables.migration(mapping))
    await admin.query(`CREATE TABLE jobs_fixture.invoices (id text PRIMARY KEY CHECK (id <> 'fail-invoice'));
      ALTER TABLE jobs_fixture.tasks ADD CHECK (operation_id <> 'fail-job');
      ALTER TABLE jobs_fixture.task_artifacts ADD CHECK (position(convert_to('fail-payload','UTF8') in payload)=0);
      CREATE TABLE jobs_fixture.receipts (id text PRIMARY KEY REFERENCES jobs_fixture.invoices(id),job_id text NOT NULL REFERENCES jobs_fixture.tasks(id),CHECK (id <> 'fail-receipt'));
      GRANT CONNECT ON DATABASE effect_jobs_d6 TO ${role}; GRANT USAGE ON SCHEMA jobs_fixture TO ${role};
      GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA jobs_fixture TO ${role}`)
    pool = new Pool({ ...config, user: role, password: secret })
    observer = new Pool({ ...config, user: role, password: secret })
    source = App.source(pool)
    adapter = Adapter.make(source)
    jobs = await make(adapter)
  }, 30000)
  afterAll(async () => {
    await pool?.end()
    await observer?.end()
    if (admin !== undefined) {
      try {
        if (schemaCreated) {
          await admin.query("DROP SCHEMA jobs_fixture CASCADE")
        }
        if (roleCreated) {
          await admin.query(`DROP OWNED BY ${role}`)
          await admin.query(`DROP ROLE ${role}`)
        }
        if (tempRemoved) {
          await admin.query("GRANT TEMPORARY ON DATABASE effect_jobs_d6 TO PUBLIC")
        }
        const cleanup = (
          await admin.query(
            "SELECT (SELECT count(*)::int FROM pg_namespace WHERE nspname='jobs_fixture') AS schemas,(SELECT count(*)::int FROM pg_roles WHERE rolname='jobs_fixture_runtime') AS roles"
          )
        ).rows[0]
        expect(cleanup).toEqual({ schemas: 0, roles: 0 })
        expect(
          source?.counters.sql.filter((s) =>
            /^(CREATE|ALTER|DROP|TRUNCATE|SAVEPOINT)/.test(s)
          )
        ).toHaveLength(0)
        if (process.env.PG_EVIDENCE_FILE) {
          writeFileSync(
            process.env.PG_EVIDENCE_FILE,
            JSON.stringify(
              {
                runtime: process.versions.bun === undefined ? "node" : "bun",
                runtimeVersion: process.versions.bun ?? process.version,
                serverVersion: version,
                driver: "8.23.0",
                borrows: source?.counters.borrows,
                sql: source?.counters.sql.length,
                ddl: source?.counters.sql.filter((s) =>
                  /^(CREATE|ALTER|DROP|TRUNCATE)/.test(s)
                ).length,
                savepoints: source?.counters.sql.filter((s) => s.startsWith("SAVEPOINT"))
                  .length,
                cleanup,
                tempRestored: tempRemoved,
                boundaries
              },
              null,
              2
            ) + "\n"
          )
        }
      } finally {
        await admin.end()
      }
    }
  }, 30000)
  const enqueue = (id: string, value = id, configured = policy, at?: number) =>
    Effect.runPromise(
      jobs.withTransaction((tx) =>
        makeProducer(configured).enqueueInTransaction(tx, input(id, value, at))
      )
    )
  const row = async (id: string) =>
    (await observer.query("SELECT * FROM jobs_fixture.tasks WHERE operation_id=$1", [id]))
      .rows[0]
  const claim = async (): Promise<ClaimedJob> => {
    const result = await Effect.runPromise(jobs.store.claim(request()))
    expect(result._tag).toBe("Claimed")
    if (result._tag !== "Claimed") {
      throw new Error("expected claim")
    }
    return result.claim
  }
  const finish = (
    claimed: ClaimedJob,
    finalization:
      | { readonly _tag: "Complete" }
      | {
          readonly _tag: "Retry"
          readonly code: FailureCodes.FailureCode
          readonly retryBefore?: number
        } = {
      _tag: "Complete"
    }
  ) =>
    Effect.runPromise(
      jobs.store.finalize({
        ownership: claimed.ownership,
        before: claimed.snapshot,
        finalization
      })
    )
  const runWorker = (
    execute: (
      input: HandlerInput<{ readonly invoiceId: string }>
    ) => Effect.Effect<void, JobFailure>
  ) =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const worker = yield* Worker.make(
            Effect.runSync(
              JobApi.make(workerGroup.name).pipe(JobApi.addGroup(workerGroup))
            ),
            {
              queues: [{ queue }]
            }
          ).pipe(
            Effect.provideService(Storage.JobStorage, jobs.storage),
            Effect.provide(
              Group.handlers(workerGroup, (_handlers) =>
                _handlers.handle("generate", execute)
              )
            )
          )
          return yield* worker.drain(queue, { maxJobs: 1, recoveryLimit: 1 })
        })
      )
    )
  const clear = async () => {
    await observer.query("DELETE FROM jobs_fixture.receipts")
    await observer.query("DELETE FROM jobs_fixture.invoices")
    await observer.query("DELETE FROM jobs_fixture.tasks")
  }
  const serverNow = async () =>
    Number(
      (
        await observer.query(
          "SELECT floor(extract(epoch FROM clock_timestamp())*1000)::bigint AS now"
        )
      ).rows[0].now
    )

  test("dispatches complete catalogs with repeated aliases and versions on several queues", async () => {
    await clear()
    const slow = Effect.runSync(Queue.make("catalog-slow"))
    const next = Effect.runSync(Job.make({ ...definition, version: 2 }))
    const other = Effect.runSync(Job.make({ ...definition, name: "invoice.other" }))
    const a = Effect.runSync(Group.make("catalog-a", { run: definition }))
    const b = Effect.runSync(Group.make("catalog-b", { run: next }))
    const c = Effect.runSync(Group.make("catalog-c", { run: other }))
    const api = Effect.runSync(
      JobApi.make("application").pipe(
        JobApi.addGroup(a),
        JobApi.addGroup(b),
        JobApi.addGroup(c)
      )
    )
    const configured = Effect.runSync(
      Policy.make({ retry: Retry.fixed(Duration.millis(1)) })
    )
    for (const job of [definition, next, other]) {
      const producer = Effect.runSync(
        Producer.make("catalog.dispatch").pipe(
          Producer.withSlot(
            "run",
            { ...job, name: job.name, version: job.version },
            { queues: [queue, slow], policy: configured }
          )
        )
      )
      for (const destination of [queue, slow]) {
        await Effect.runPromise(
          jobs.withTransaction(() =>
            producer.enqueue({
              slot: "run",
              operationId: `${destination.name}/${job.name}/${job.version}`,
              queue: destination.name,
              payload: { invoiceId: "catalog-invoice" }
            })
          )
        )
      }
    }
    let retried = false
    const seen: string[] = []
    const execute = (input: HandlerInput<{ readonly invoiceId: string }>) =>
      Effect.gen(function* () {
        expect(input.payload.invoiceId).toBe("catalog-invoice")
        const identity = input.context.catalog
        if (!retried && identity.name === definition.name && identity.version === 1) {
          retried = true
          return yield* Effect.fail(
            JobFailures.Retry({
              code: FailureCodes.define({ retry: "catalog_retry" }).retry
            })
          )
        }
        seen.push(`${identity.queue}/${identity.name}/${identity.version}`)
      })
    await Effect.runPromise(
      Effect.gen(function* () {
        const worker = yield* Worker.make(api, {
          queues: [
            { queue, concurrency: 2 },
            { queue: slow, concurrency: 1 }
          ]
        })
        yield* worker.drain(queue)
        yield* worker.drain(slow)
        yield* Effect.sleep("10 millis")
        yield* worker.drain(queue)
        yield* worker.drain(slow)
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            Group.handlers(a, (h) => h.handle("run", execute)),
            Group.handlers(b, (h) => h.handle("run", execute)),
            Group.handlers(c, (h) => h.handle("run", execute)),
            Layer.succeed(Storage.JobStorage, jobs.storage)
          )
        )
      )
    )
    expect(seen).toHaveLength(6)
    expect(new Set(seen).size).toBe(6)
    const rows = (
      await observer.query(
        "SELECT state, attempts_made::int AS attempts_made FROM jobs_fixture.tasks"
      )
    ).rows
    expect(rows).toHaveLength(6)
    expect(rows.every((row) => row.state === "Completed")).toBe(true)
    expect(rows.map((row) => row.attempts_made).sort((a, b) => a - b)).toEqual([
      1, 1, 1, 1, 1, 2
    ])
  })

  test("read-only schedule hints use one DB clock, bound unsupported heads and isolate queue recovery", async () => {
    await clear()
    const now = await serverNow()
    await enqueue("schedule-active", "active", policy, now - 1000)
    const active = await claim()
    const retryPolicy = Effect.runSync(
      Policy.make({
        retry: Retry.fixed(Duration.seconds(30)).pipe(Retry.maxFinalizedAttempts(3))
      })
    )
    await enqueue("schedule-retry", "retry", retryPolicy, now - 500)
    await finish(await claim(), {
      _tag: "Retry",
      code: FailureCodes.define({ temporary: "schedule_retry" }).temporary
    })
    await enqueue("schedule-terminal", "terminal", policy, now - 500)
    await finish(await claim())
    await enqueue("schedule-future", "future", policy, now + 60000)
    const unsupported = Effect.runSync(
      Producer.make("billing.schedule-v2").pipe(
        Producer.withSlot(
          "generate",
          Effect.runSync(
            Job.make({
              name: definition.name,
              version: 2,
              payload: definition.payload
            })
          ),
          { queue, policy }
        )
      )
    )
    await Effect.runPromise(
      jobs.withTransaction(() =>
        unsupported.enqueue({
          slot: "generate",
          operationId: "schedule-unsupported",
          payload: { invoiceId: "PRIVATE_SCHEDULE_PAYLOAD" },
          availableAt: DateTime.makeUnsafe(now - 10000)
        })
      )
    )
    const otherQueue = Effect.runSync(Queue.make("schedule-other"))
    const other = Effect.runSync(
      Producer.make("billing.schedule-other").pipe(
        Producer.withSlot("generate", definition, { queue: otherQueue, policy })
      )
    )
    await Effect.runPromise(
      jobs.withTransaction(() =>
        other.enqueue({
          slot: "generate",
          operationId: "schedule-other",
          payload: { invoiceId: "other" },
          availableAt: DateTime.makeUnsafe(now - 20000)
        })
      )
    )
    const otherClaim = await Effect.runPromise(
      jobs.store.claim({
        queue: otherQueue.name,
        supportedCatalog: [{ ...catalog, queue: otherQueue.name }],
        leaseToken: randomUUID()
      })
    )
    expect(otherClaim._tag).toBe("Claimed")
    await observer.query(
      "UPDATE jobs_fixture.tasks SET lease_expires_at=1 WHERE operation_id='schedule-other'"
    )
    const beforeRows = (
      await observer.query("SELECT * FROM jobs_fixture.tasks ORDER BY id")
    ).rows
    const beforeRead = source.counters.sql.length
    const clockBefore = await serverNow()
    const small = await Effect.runPromise(
      jobs.schedule.read({ queue: queue.name, supportedCatalog: [catalog], limit: 1 })
    )
    expect(small).toMatchObject({
      nextAvailableAt: null,
      nextRecoveryAt: active.ownership.leaseExpiresAt,
      saturated: true
    })
    const full = await Effect.runPromise(
      Schedule.observe(workerGroup, queue, { limit: 500 }).pipe(
        Effect.provide(Schedule.layer(jobs.schedule))
      )
    )
    const clockAfter = await serverNow()
    expect(full.observedAt).toBeGreaterThanOrEqual(clockBefore)
    expect(full.observedAt).toBeLessThanOrEqual(clockAfter)
    expect(full.nextAvailableAt).toBe(Number((await row("schedule-retry")).available_at))
    expect(full.nextRecoveryAt).toBe(active.ownership.leaseExpiresAt)
    expect(full.saturated).toBe(false)
    expect(Object.keys(full).sort()).toEqual([
      "nextAvailableAt",
      "nextRecoveryAt",
      "observedAt",
      "saturated"
    ])
    expect(JSON.stringify(full)).not.toContain("PRIVATE_SCHEDULE_PAYLOAD")
    expect(
      (await observer.query("SELECT * FROM jobs_fixture.tasks ORDER BY id")).rows
    ).toEqual(beforeRows)
    expect(
      source.counters.sql
        .slice(beforeRead)
        .some((sql) => /\b(?:UPDATE|DELETE|INSERT|FOR UPDATE|SKIP LOCKED)\b/.test(sql))
    ).toBe(false)
  })

  test("the worker catalog observes a future report that a billing-only read misses", async () => {
    await clear()
    const report = Effect.runSync(
      Job.make({ name: "report.generate", payload: Schema.String })
    )
    const reports = Effect.runSync(Group.make("reports", { report }))
    const api = Effect.runSync(
      JobApi.make("billing-and-reports").pipe(
        JobApi.addGroup(workerGroup),
        JobApi.addGroup(reports)
      )
    )
    const producer = Effect.runSync(
      Producer.make("reports.request").pipe(
        Producer.withSlot("report", report, { queue, policy })
      )
    )
    const due = (await serverNow()) + 10_000
    await Effect.runPromise(
      jobs.withTransaction(() =>
        producer.enqueue({
          operationId: "future-report",
          slot: "report",
          payload: "report",
          availableAt: DateTime.makeUnsafe(due)
        })
      )
    )
    const drain = await Effect.runPromise(
      Effect.gen(function* () {
        const worker = yield* Worker.make(api, { queues: [{ queue }] })
        return yield* worker.drain(queue)
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(Storage.JobStorage, jobs.storage),
            Group.handlers(workerGroup, (h) =>
              h.handle("generate", () => Effect.die("unexpected invoice claim"))
            ),
            Group.handlers(reports, (h) =>
              h.handle("report", () => Effect.die("report is not yet due"))
            )
          )
        )
      )
    )
    expect(drain).toMatchObject({ _tag: "Idle", claimed: 0 })
    const schedule = Schedule.layer(jobs.schedule)
    const billing = await Effect.runPromise(
      Schedule.observe(workerGroup, queue).pipe(Effect.provide(schedule))
    )
    const combined = await Effect.runPromise(
      Schedule.observe(api, queue).pipe(Effect.provide(schedule))
    )
    expect(billing).toMatchObject({ nextAvailableAt: null, saturated: false })
    expect(combined).toMatchObject({ nextAvailableAt: due, saturated: false })
    expect(due - combined.observedAt).toBeGreaterThan(0)
    expect(due - combined.observedAt).toBeLessThan(60_000)
  })

  test("schedule rejects invalid selections before SQL and rejects an ambient owning transaction", async () => {
    const request = { queue: queue.name, supportedCatalog: [catalog], limit: 100 }
    const borrows = source.counters.borrows
    const sql = source.counters.sql.length
    for (const invalid of [
      { ...request, limit: 501 },
      { ...request, supportedCatalog: [{ ...catalog, queue: "other" }] }
    ]) {
      expect(
        await Effect.runPromise(jobs.schedule.read(invalid).pipe(Effect.result))
      ).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "JobScheduleProtocolError", reason: "invalid-input" }
      })
    }
    expect(source.counters.borrows).toBe(borrows)
    expect(source.counters.sql).toHaveLength(sql)
    expect(
      await Effect.runPromise(
        jobs.withTransaction(() => jobs.schedule.read(request)).pipe(Effect.result)
      )
    ).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "PostgreSqlInvalidHandle", reason: "active-transaction" }
    })
  })

  test("polling shutdown permits durable graceful finalization but forced execution remains Active", async () => {
    for (const completes of [true, false]) {
      await clear()
      await enqueue(`shutdown-${completes}`)
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const reached = yield* Deferred.make<void>()
            const finish = yield* Deferred.make<void>()
            const worker = Worker.layer(
              Effect.runSync(
                JobApi.make(workerGroup.name).pipe(JobApi.addGroup(workerGroup))
              ),
              { queues: [{ queue }] }
            ).pipe(
              Layer.provide(
                Layer.mergeAll(
                  Layer.succeed(Storage.JobStorage, jobs.storage),
                  Group.handlers(workerGroup, (_handlers) =>
                    _handlers.handle("generate", () =>
                      Deferred.succeed(reached, undefined).pipe(
                        Effect.andThen(Deferred.await(finish))
                      )
                    )
                  )
                )
              )
            )
            const scope = yield* Scope.fork(yield* Scope.Scope)
            yield* Scope.provide(scope)(
              Layer.build(
                Polling.layer([queue], {
                  maxJobs: 1,
                  recoveryLimit: 1,
                  shutdownGrace: Duration.millis(completes ? 1000 : 10)
                }).pipe(Layer.provide(worker))
              )
            )
            yield* Deferred.await(reached)
            const closing = yield* Scope.close(scope, Exit.void).pipe(Effect.forkChild)
            yield* Effect.yieldNow
            if (completes) {
              yield* Deferred.succeed(finish, undefined)
            }
            yield* Fiber.join(closing)
          })
        )
      )
      expect(await row(`shutdown-${completes}`)).toMatchObject({
        state: completes ? "Completed" : "Active",
        attempts_made: completes ? "1" : "0",
        stalled_count: "0"
      })
    }
  })

  test("jobs Layer provides the same configured JobStorage to a group worker", async () => {
    await clear()
    await enqueue("storage-service")
    const borrows = source.counters.borrows
    const jobsLayer = Jobs.layerNoDeps({
      ...mapping,
      operationResponseBudget: Duration.millis(100)
    }).pipe(Layer.provide(Layer.succeed(PostgreSqlApplication, adapter)))
    const workerLayer = Worker.layer(
      Effect.runSync(JobApi.make(workerGroup.name).pipe(JobApi.addGroup(workerGroup))),
      { queues: [{ queue }] }
    ).pipe(
      Layer.provideMerge(jobsLayer),
      Layer.provide(
        Group.handlers(workerGroup, (_handlers) =>
          _handlers.handle("generate", () => Effect.void)
        )
      )
    )
    expect(source.counters.borrows).toBe(borrows)
    await Effect.runPromise(
      Effect.gen(function* () {
        const configured = yield* Jobs.PostgreSqlJobs
        const storage = yield* Storage.JobStorage
        expect(storage).toBe(configured.storage)
        expect(storage.operationResponseBudgetMillis).toBe(
          configured.operationResponseBudgetMillis
        )
        expect(source.counters.borrows).toBe(borrows)
        const hint = yield* Schedule.observe(workerGroup, queue)
        expect(hint.nextAvailableAt).not.toBeNull()
        expect(hint.nextRecoveryAt).toBeNull()
        expect(
          yield* Worker.drain(queue, { maxJobs: 1, recoveryLimit: 1 })
        ).toMatchObject({ _tag: "MoreWork", claimed: 1 })
      }).pipe(Effect.provide(workerLayer))
    )
    expect((await row("storage-service")).state).toBe("Completed")
  })
  test("actual pinned runtime/server and no runtime DDL, savepoint or pool ownership", async () => {
    expect(version.split(" ")[0]).toBe("16.15")
    expect(process.versions.bun === undefined ? "node" : "bun").toBe(
      process.env.PG_EXPECT_RUNTIME
    )
    expect(process.versions.bun ?? process.version).toBe(
      process.versions.bun === undefined ? "v24.15.0" : "1.4.2"
    )
    expect(
      JSON.parse(
        readFileSync(createRequire(import.meta.url).resolve("pg/package.json"), "utf8")
      ).version
    ).toBe("8.23.0")
    const before = source.counters.borrows
    await make(adapter)
    expect(source.counters.borrows).toBe(before)
    expect(
      source.counters.sql.some((s) => /^(CREATE|ALTER|DROP|TRUNCATE|SAVEPOINT)/.test(s))
    ).toBe(false)
    expect((await pool.query("SELECT 1 AS n")).rows[0].n).toBe(1)
    for (const sql of [
      "CREATE TABLE jobs_fixture.denied (id int)",
      "CREATE TEMP TABLE denied (id int)",
      "TRUNCATE jobs_fixture.tasks"
    ]) {
      await expect(pool.query(sql)).rejects.toMatchObject({ code: "42501" })
    }
  })
  test("neutral invoice, actual definition/payload and receipt commit atomically", async () => {
    await clear()
    const result = await Effect.runPromise(
      adapter.applicationTransaction((handle) =>
        jobs.joinTransaction(handle, (tx) =>
          Effect.gen(function* () {
            yield* handle.query("INSERT INTO jobs_fixture.invoices(id) VALUES ($1)", [
              "atomic"
            ])
            const produced = yield* producer.enqueueInTransaction(tx, input("atomic"))
            yield* handle.query(
              "INSERT INTO jobs_fixture.receipts(id,job_id) VALUES ($1,$2)",
              ["atomic", produced.jobId]
            )
            return produced
          })
        )
      )
    )
    expect((await row("atomic")).id).toBe(result.jobId)
    const stored = (
      await observer.query("SELECT * FROM jobs_fixture.task_artifacts WHERE job_id=$1", [
        result.jobId
      ])
    ).rows[0]
    expect(new TextDecoder().decode(stored.payload)).toBe('{"invoiceId":"atomic"}')
    expect(
      (await observer.query("SELECT count(*)::int AS n FROM jobs_fixture.receipts"))
        .rows[0].n
    ).toBe(1)
  })
  test("recovery locks and changes only expired rows in the requested queue", async () => {
    await clear()
    const otherQueue = Effect.runSync(Queue.make("billing-other"))
    const other = Effect.runSync(
      Producer.make(producer.operation).pipe(
        Producer.withSlot("generate", definition, { queue: otherQueue, policy })
      )
    )
    const first = await Effect.runPromise(
      jobs.withTransaction(() => producer.enqueue(input("recover-billing")))
    )
    const second = await Effect.runPromise(
      jobs.withTransaction(() => other.enqueue(input("recover-other")))
    )
    expect((await Effect.runPromise(jobs.store.claim(request())))._tag).toBe("Claimed")
    expect(
      (
        await Effect.runPromise(
          jobs.store.claim({
            queue: otherQueue.name,
            supportedCatalog: [{ ...catalog, queue: otherQueue.name }],
            leaseToken: randomUUID()
          })
        )
      )._tag
    ).toBe("Claimed")
    await observer.query(
      "UPDATE jobs_fixture.tasks SET lease_expires_at=1 WHERE id=ANY($1::text[])",
      [[first.jobId, second.jobId]]
    )
    const before = await row("recover-other")
    expect(await Effect.runPromise(jobs.store.recoverExpired(queue.name, 1))).toBe(1)
    expect((await row("recover-billing")).state).toBe("Pending")
    expect(await row("recover-other")).toEqual(before)
    expect(await Effect.runPromise(jobs.store.recoverExpired(otherQueue.name, 1))).toBe(1)
    expect((await row("recover-other")).state).toBe("Pending")
  })

  test("installed neutral transaction through worker retry, unknown recovery, completion and bounded cleanup", async () => {
    await clear()
    const id = "pipeline"
    const produced = await Effect.runPromise(
      adapter.applicationTransaction((handle) =>
        jobs.joinTransaction(handle, (tx) =>
          Effect.gen(function* () {
            yield* handle.query("INSERT INTO jobs_fixture.invoices(id) VALUES ($1)", [id])
            const result = yield* producer.enqueueInTransaction(tx, input(id))
            yield* handle.query(
              "INSERT INTO jobs_fixture.receipts(id,job_id) VALUES ($1,$2)",
              [id, result.jobId]
            )
            return result
          })
        )
      )
    )
    const seen: Array<number> = []
    const execute = (value: HandlerInput<{ readonly invoiceId: string }>) =>
      Effect.suspend((): Effect.Effect<void, JobFailure> => {
        expect(value.payload.invoiceId).toBe(id)
        expect(value.context.jobId).toBe(produced.jobId)
        seen.push(value.context.nextFinalizationNumber)
        if (seen.length === 1) {
          return Effect.fail(
            JobFailures.Retry({ code: FailureCodes.define({ value: "temporary" }).value })
          )
        }
        if (seen.length === 2) {
          return Effect.fail(JobFailures.OutcomeUnknown())
        }
        return Effect.void
      })
    await runWorker(execute)
    const retry = await row(id)
    expect(retry.state).toBe("RetryScheduled")
    expect(Number(retry.available_at) - Number(retry.updated_at)).toBe(5000)
    await observer.query("UPDATE jobs_fixture.tasks SET available_at=1 WHERE id=$1", [
      produced.jobId
    ])
    await runWorker(execute)
    expect(await row(id)).toMatchObject({ state: "Active" })
    expect(Number((await row(id)).attempts_made)).toBe(1)
    await observer.query("UPDATE jobs_fixture.tasks SET lease_expires_at=1 WHERE id=$1", [
      produced.jobId
    ])
    expect(await Effect.runPromise(jobs.store.recoverExpired(queue.name, 1))).toBe(1)
    await observer.query("UPDATE jobs_fixture.tasks SET available_at=1 WHERE id=$1", [
      produced.jobId
    ])
    await runWorker(execute)
    expect(seen).toEqual([1, 2, 2])
    expect(await row(id)).toMatchObject({ state: "Completed" })
    expect(Number((await row(id)).attempts_made)).toBe(2)
    expect(Number((await row(id)).stalled_count)).toBe(1)
    // Application owns removal of its receipt before selecting generic cleanup.
    await observer.query("DELETE FROM jobs_fixture.receipts WHERE id=$1", [id])
    expect(await Effect.runPromise(jobs.cleanup.cleanup(1))).toBe(1)
    expect(
      (
        await observer.query(
          "SELECT count(*)::int AS n FROM jobs_fixture.task_artifacts WHERE job_id=$1",
          [produced.jobId]
        )
      ).rows[0].n
    ).toBe(0)
  })
  test("Retry.none disables scheduled retries while unknown outcomes still recover once", async () => {
    await clear()
    const id = "retry-none"
    const noRetries = await Effect.runPromise(
      Policy.make({ retry: Retry.none, maxStalledCount: 1 })
    )
    const produced = await enqueue(id, id, noRetries)
    const seen: number[] = []
    const code = FailureCodes.define({ busy: "provider_busy" }).busy
    const handler = (input: HandlerInput<{ readonly invoiceId: string }>) => {
      seen.push(input.context.nextFinalizationNumber)
      return Effect.fail(
        seen.length === 1 ? JobFailures.OutcomeUnknown() : JobFailures.Retry({ code })
      )
    }
    await runWorker(handler)
    const uncertain = await row(id)
    expect(uncertain).toMatchObject({ state: "Active", last_failure_code: null })
    expect(Number(uncertain.attempts_made)).toBe(0)
    expect(Number(uncertain.stalled_count)).toBe(0)
    expect(seen).toEqual([1])

    await observer.query("UPDATE jobs_fixture.tasks SET lease_expires_at=1 WHERE id=$1", [
      produced.jobId
    ])
    expect(await Effect.runPromise(jobs.store.recoverExpired(queue.name, 1))).toBe(1)
    const recovered = await row(id)
    expect(recovered.state).toBe("Pending")
    expect(Number(recovered.stalled_count)).toBe(1)
    expect(Number(recovered.attempts_made)).toBe(0)

    await runWorker(handler)
    const finalized = await row(id)
    expect(finalized).toMatchObject({
      state: "Dead",
      last_failure_code: code,
      available_at: recovered.available_at
    })
    expect(Number(finalized.attempts_made)).toBe(1)
    await runWorker(handler)
    expect(seen).toEqual([1, 1])
  })
  test.each(["Dead", "Retry"])(
    "a standalone %s row cannot prove which terminal command ran",
    async (tag) => {
      await clear()
      const policy = await Effect.runPromise(Policy.make({ retry: Retry.none }))
      await enqueue("ambiguous", "ambiguous", policy)
      const active = await claim()
      const code = FailureCodes.define({ stopped: "provider_stopped" }).stopped
      const command = (kind: string) => ({
        ownership: active.ownership,
        before: active.snapshot,
        finalization:
          kind === "Dead"
            ? Lifecycle.JobFinalizations.Dead({ code })
            : Lifecycle.JobFinalizations.Retry({ code })
      })
      expect(await Effect.runPromise(jobs.store.finalize(command(tag)))).toEqual({
        _tag: "Applied"
      })
      for (const kind of ["Dead", "Retry"]) {
        expect(
          await Effect.runPromise(jobs.store.reconcileFinalization(command(kind)))
        ).toEqual({ _tag: "Unknown" })
      }
      expect(await row("ambiguous")).toMatchObject({
        state: "Dead",
        last_failure_code: code
      })
    }
  )
  test("explicit readiness validates relations/constraints/indexes; missing mapping fails finitely without DDL", async () => {
    await Effect.runPromise(jobs.ready)
    const missing = await Effect.runPromise(
      Jobs.make({
        ...mapping,
        jobsTable: "absent",
        operationResponseBudget: Duration.millis(100)
      }).pipe(Effect.provideService(PostgreSqlApplication, adapter))
    )
    const missingResult = await Effect.runPromise(Effect.flip(missing.ready))
    expect(missingResult).toMatchObject({
      _tag: "PostgreSqlFailure",
      commitKnowledge: "NotCommitted"
    })
    expect(missingResult).not.toHaveProperty("readiness")
    const name = Tables.indexPrefix(mapping) + "_due"
    await admin.query(`DROP INDEX jobs_fixture."${name}"`)
    try {
      await expect(Effect.runPromise(jobs.ready)).rejects.toMatchObject({
        _tag: "PostgreSqlFailure",
        commitKnowledge: "NotCommitted",
        readiness: { reason: "missing-required-index", check: "claim" }
      })
    } finally {
      await admin.query(
        `CREATE INDEX "${name}" ON jobs_fixture.tasks(queue,kind,version,available_at,id) WHERE state IN ('Pending','RetryScheduled')`
      )
    }
    await Effect.runPromise(jobs.ready)
  })
  test.each([
    { layout: "as the only producer key", replaceCanonical: true },
    { layout: "alongside the canonical producer key", replaceCanonical: false }
  ])("readiness rejects a deferrable arbiter $layout", async (variant) => {
    await Effect.runPromise(jobs.ready)
    const table = "jobs_fixture.tasks"
    const canonical = "tasks_operation_operation_id_slot_key"
    const columns = "operation, operation_id, slot"
    const deferred = variant.replaceCanonical
      ? `UNIQUE (${columns}) DEFERRABLE INITIALLY DEFERRED`
      : "UNIQUE (slot, operation_id, operation) INCLUDE (queue) DEFERRABLE INITIALLY IMMEDIATE"
    await admin.query(`ALTER TABLE ${table}
      ${variant.replaceCanonical ? `DROP CONSTRAINT ${canonical},` : ""}
      ADD CONSTRAINT readiness_deferred_producer_key ${deferred}`)
    try {
      await expect(
        observer.query(`INSERT INTO ${table}
          (id, operation, operation_id, slot, queue, kind, version, policy, state, available_at, updated_at)
          VALUES ('readiness-probe', 'fixture', 'probe', 'job', 'fixture', 'fixture', 1, '{}', 'Pending', 0, 0)
          ON CONFLICT (${columns}) DO NOTHING`)
      ).rejects.toMatchObject({ code: "55000" })
      await expect(Effect.runPromise(jobs.ready)).rejects.toMatchObject({
        _tag: "PostgreSqlFailure",
        commitKnowledge: "NotCommitted",
        readiness: { reason: "missing-required-constraint", check: "job-keys" }
      })
    } finally {
      await admin.query(`ALTER TABLE ${table}
        DROP CONSTRAINT readiness_deferred_producer_key
        ${variant.replaceCanonical ? `, ADD CONSTRAINT ${canonical} UNIQUE (${columns})` : ""}`)
    }
    await Effect.runPromise(jobs.ready)
  })
  test("real CHECK failures at each production INSERT boundary roll back invoice/job/payload/receipt", async () => {
    for (const id of ["fail-invoice", "fail-job", "fail-payload", "fail-receipt"]) {
      await clear()
      let calls = 0
      const exit = await Effect.runPromiseExit(
        adapter.applicationTransaction((handle) =>
          jobs.joinTransaction(handle, (tx) =>
            Effect.gen(function* () {
              calls++
              yield* handle.query("INSERT INTO jobs_fixture.invoices VALUES ($1)", [id])
              const created = yield* producer.enqueueInTransaction(tx, input(id))
              yield* handle.query("INSERT INTO jobs_fixture.receipts VALUES ($1,$2)", [
                id,
                created.jobId
              ])
            })
          )
        )
      )
      expect(Exit.isFailure(exit)).toBe(true)
      expect(calls).toBe(1)
      expect(
        (await observer.query("SELECT count(*)::int AS n FROM jobs_fixture.invoices"))
          .rows[0].n
      ).toBe(0)
      expect(
        (await observer.query("SELECT count(*)::int AS n FROM jobs_fixture.tasks"))
          .rows[0].n
      ).toBe(0)
      expect(
        (
          await observer.query(
            "SELECT count(*)::int AS n FROM jobs_fixture.task_artifacts"
          )
        ).rows[0].n
      ).toBe(0)
      expect(
        (await observer.query("SELECT count(*)::int AS n FROM jobs_fixture.receipts"))
          .rows[0].n
      ).toBe(0)
    }
  })
  test("protected semantic fingerprints exclude encryption randomness without overwriting stored bytes", async () => {
    await clear()
    const protectedDefinition = Effect.runSync(
      Job.make({
        name: "invoice.private",
        version: 1,
        payload: Schema.Struct({
          secret: Payload.protected(
            Schema.Struct({ envelope: Schema.String, fingerprint: Schema.String })
          )
        })
      })
    )
    const protectedProducer = Effect.runSync(
      Producer.make(producer.operation).pipe(
        Producer.withSlot("generate", protectedDefinition, { queue, policy })
      )
    )
    const produce = (envelope: string, fingerprint: string) =>
      Effect.runPromise(
        jobs.withTransaction((tx) =>
          protectedProducer.enqueueInTransaction(tx, {
            operationId: "protected",
            slot: "generate",
            payload: { secret: { envelope, fingerprint } }
          })
        )
      )
    const first = await produce("random-ciphertext-a", "stable-keyed-fingerprint")
    expect(
      await produce("random-ciphertext-b", "stable-keyed-fingerprint")
    ).toMatchObject({ _tag: "AlreadyPresent", jobId: first.jobId })
    await expect(
      produce("random-ciphertext-c", "different-keyed-fingerprint")
    ).rejects.toMatchObject({ _tag: "JobIntegrityConflict" })
    const stored = (
      await observer.query(
        "SELECT payload FROM jobs_fixture.task_artifacts WHERE job_id=$1",
        [first.jobId]
      )
    ).rows[0]
    expect(new TextDecoder().decode(stored.payload)).toContain("random-ciphertext-a")
  })
  test("joined success is provisional; owner failure rolls back all writes without inner controls", async () => {
    await clear()
    const failure = { _tag: "OwnerRejected" }
    const before = source.counters.borrows
    const exit = await Effect.runPromise(
      Effect.exit(
        adapter.applicationTransaction((handle) =>
          jobs.joinTransaction(handle, (tx) =>
            Effect.gen(function* () {
              yield* handle.query(
                "INSERT INTO jobs_fixture.invoices VALUES ('rolled-back')"
              )
              const created = yield* producer.enqueueInTransaction(
                tx,
                input("rolled-back")
              )
              yield* handle.query(
                "INSERT INTO jobs_fixture.receipts VALUES ('rolled-back',$1)",
                [created.jobId]
              )
              return yield* Effect.fail(failure)
            })
          )
        )
      )
    )
    expect(Exit.isFailure(exit)).toBe(true)
    expect(source.counters.borrows - before).toBe(1)
    expect(await row("rolled-back")).toBeUndefined()
    expect(
      (await observer.query("SELECT count(*)::int AS n FROM jobs_fixture.invoices"))
        .rows[0].n
    ).toBe(0)
  })
  test("conforms to the claim reserve boundary on real PostgreSQL", async () => {
    await verifyClaimReserve(async (reserveMillis) => {
      await clear()
      const id = `claim-reserve-${reserveMillis}`
      const configured = await Effect.runPromise(
        Policy.make({
          attemptTimeout: Duration.seconds(5),
          leaseDuration: Duration.millis(5_000 + reserveMillis)
        })
      )
      const oldBudget = await Effect.runPromise(
        Jobs.make({ ...mapping, operationResponseBudget: Duration.millis(99) }).pipe(
          Effect.provideService(PostgreSqlApplication, adapter)
        )
      )
      await Effect.runPromise(
        oldBudget.withTransaction((tx) =>
          makeProducer(configured).enqueueInTransaction(tx, input(id, id, 1_000))
        )
      )
      const dbTimes: Array<number> = []
      const measured = await make({
        ...adapter,
        ownedTransaction: (body) =>
          adapter.ownedTransaction((query) =>
            body({
              query: (sql, values) =>
                query.query(sql, values).pipe(
                  Effect.tap((rows) =>
                    Effect.sync(() => {
                      if (sql.includes(" AS now")) {
                        dbTimes.push(Number(rows[0]?.now))
                      }
                    })
                  )
                )
            })
          )
      })
      return {
        catalog,
        claim: (claimRequest) =>
          Effect.runPromise(measured.store.claim(claimRequest).pipe(Effect.result)),
        read: async () => {
          const snapshot = await row(id)
          return { state: snapshot.state, leaseToken: snapshot.lease_token, snapshot }
        },
        expectAccepted: (result) => {
          expect(dbTimes).toHaveLength(2)
          const [selected, afterCommit] = dbTimes
          expect(selected).toBeGreaterThan(1_000)
          expect(afterCommit).toBeGreaterThanOrEqual(selected!)
          expect(result._tag).toBe(afterCommit === selected ? "Claimed" : "Unknown")
        }
      }
    })
  })

  test("reports a sanitized claim diagnostic and retains an incompatible head", async () => {
    await clear()
    const tight = await Effect.runPromise(
      Policy.make({
        attemptTimeout: Duration.seconds(5),
        leaseDuration: Duration.millis(5_100)
      })
    )
    const wide = await Effect.runPromise(
      Policy.make({
        attemptTimeout: Duration.seconds(5),
        leaseDuration: Duration.millis(5_500)
      })
    )
    const head = await enqueue("retained-head", "PRIVATE_RESERVE_PAYLOAD", tight, 1_000)
    await enqueue("retained-tail", "tail", wide, 1_001)
    const before = await row("retained-head")
    const tail = await row("retained-tail")
    const statements: Array<string> = []
    const measured: ApplicationAdapter = {
      ...adapter,
      ownedTransaction: (body) =>
        adapter.ownedTransaction((query) =>
          body({
            query: (sql, values) => {
              statements.push(sql)
              return query.query(sql, values)
            }
          })
        )
    }
    const incompatible = await Effect.runPromise(
      Jobs.make({ ...mapping, operationResponseBudget: Duration.millis(500) }).pipe(
        Effect.provideService(PostgreSqlApplication, measured)
      )
    )
    for (let attempt = 0; attempt < 2; attempt++) {
      statements.length = 0
      expect(
        await Effect.runPromise(incompatible.store.claim(request()).pipe(Effect.result))
      ).toMatchObject({
        _tag: "Failure",
        failure: {
          _tag: "JobPolicyIncompatible",
          reserveMillis: 100,
          requiredMillis: 500
        }
      })
      expect(statements).toEqual([
        expect.stringContaining("clock_timestamp()"),
        expect.stringContaining(
          "ORDER BY j.available_at,j.id LIMIT 1 FOR UPDATE OF j SKIP LOCKED"
        )
      ])
    }

    const logs: Array<string> = []
    const spans: Array<Tracer.NativeSpan> = []
    const logger = Logger.make((options) => logs.push(Logger.formatJson.log(options)))
    const tracer = Tracer.make({
      span(options) {
        const span = new Tracer.NativeSpan(options)
        spans.push(span)
        return span
      }
    })
    let executions = 0
    const handlers = Group.handlers(workerGroup, (installer) =>
      installer.handle("generate", () =>
        Effect.sync(() => {
          executions++
        })
      )
    )
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const api = yield* JobApi.make(workerGroup.name).pipe(
          JobApi.addGroup(workerGroup)
        )
        const worker = yield* Worker.make(api, { queues: [{ queue }] })
        return yield* worker.drain(queue)
      }).pipe(
        Effect.provide(Layer.mergeAll(handlers, Logger.layer([logger]))),
        Effect.provideService(Storage.JobStorage, incompatible.storage),
        Effect.provideService(Tracer.Tracer, tracer)
      )
    )
    expect(result).toEqual({
      _tag: "Backoff",
      phase: "claim",
      claimed: 0,
      recovered: 0,
      reason: "JobPolicyIncompatible"
    })
    expect(executions).toBe(0)
    expect(await row("retained-head")).toEqual(before)
    expect(await row("retained-tail")).toEqual(tail)
    const claimSpan = spans.find((span) => span.name === "effect-jobs.claim")
    expect(Object.fromEntries(claimSpan!.attributes)).toMatchObject({
      "jobs.reason": "JobPolicyIncompatible",
      "jobs.reserve_millis": 100,
      "jobs.required_millis": 500
    })
    expect(claimSpan!.status).toMatchObject({ _tag: "Ended", exit: Exit.void })
    expect(
      logs.some(
        (line) =>
          line.includes('"jobs.reason":"JobPolicyIncompatible"') &&
          line.includes('"jobs.reserve_millis":100') &&
          line.includes('"jobs.required_millis":500')
      )
    ).toBe(true)
    const telemetry = JSON.stringify([logs, spans.map((span) => [...span.attributes])])
    for (const secret of [
      head.jobId,
      tail.id,
      "retained-head",
      "PRIVATE_RESERVE_PAYLOAD"
    ]) {
      expect(telemetry).not.toContain(secret)
    }
    const priorBudget = await Effect.runPromise(
      Jobs.make({ ...mapping, operationResponseBudget: Duration.millis(50) }).pipe(
        Effect.provideService(PostgreSqlApplication, adapter)
      )
    )
    const restored = await Effect.runPromise(
      Effect.gen(function* () {
        const api = yield* JobApi.make(workerGroup.name).pipe(
          JobApi.addGroup(workerGroup)
        )
        const worker = yield* Worker.make(api, { queues: [{ queue }] })
        return yield* worker.drain(queue, { maxJobs: 1 })
      }).pipe(
        Effect.provide(handlers),
        Effect.provideService(Storage.JobStorage, priorBudget.storage)
      )
    )
    expect(restored).toMatchObject({ _tag: "MoreWork", claimed: 1 })
    expect(executions).toBe(1)
    expect((await row("retained-head")).state).toBe("Completed")
    expect(await row("retained-tail")).toEqual(tail)
  })

  test("the documented preflight blocks even future outstanding work", async () => {
    await clear()
    const spec = readFileSync(
      new URL("../../specs/postgresql-jobs.md", import.meta.url),
      "utf8"
    )
    const sql = spec
      .split("<!-- response-budget-preflight -->")[1]
      ?.split("```sql\n")[1]
      ?.split("```")[0]
    expect(sql).toBeDefined()
    const tight = await Effect.runPromise(
      Policy.make({
        attemptTimeout: Duration.seconds(5),
        leaseDuration: Duration.millis(5_300)
      })
    )
    const wide = await Effect.runPromise(
      Policy.make({
        attemptTimeout: Duration.seconds(5),
        leaseDuration: Duration.millis(5_500)
      })
    )
    const later = (await serverNow()) + 86_400_000
    await enqueue("future-incompatible", "pending", tight, later)
    await enqueue("retry-incompatible", "retry", tight, 1_000)
    await enqueue("compatible", "eligible", wide, later)
    const active = await claim()
    await finish(active, {
      _tag: "Retry",
      code: FailureCodes.define({ retry: "preflight_retry" }).retry
    })
    await observer.query(
      "UPDATE jobs_fixture.tasks SET available_at=$1 WHERE operation_id='retry-incompatible'",
      [later]
    )
    expect((await row("retry-incompatible")).state).toBe("RetryScheduled")
    const connection = await observer.connect()
    try {
      await expect(connection.query(sql!)).rejects.toThrow(
        "Response budget preflight blocked by 2 outstanding job(s)"
      )
      await connection.query("ROLLBACK")
      expect((await row("future-incompatible")).state).toBe("Pending")
      expect((await row("retry-incompatible")).state).toBe("RetryScheduled")
      // Remove only the fixture rows to prove the exact-budget control passes.
      await observer.query(
        "DELETE FROM jobs_fixture.tasks WHERE operation_id IN ('future-incompatible','retry-incompatible')"
      )
      await expect(connection.query(sql!)).resolves.toBeDefined()
    } finally {
      await connection.query("ROLLBACK")
      connection.release()
    }
  })

  test.each(["Redrive", "CorrectedRedrive"] as const)(
    "%s uses a queue-independent contract and the retained source route",
    async (mode) => {
      await clear()
      const operatorJobs = await make({
        ...adapter,
        ambient: Effect.flatMap(App.activeHandle, (handle) =>
          Option.isNone(handle)
            ? Effect.fail(new PostgreSqlInvalidHandle({ reason: "inactive-handle" }))
            : adapter.validate(handle.value)
        )
      })
      const original = await enqueue("contract-source", "original")
      await observer.query(
        "UPDATE jobs_fixture.tasks SET queue='retained-route',state='Dead',completed_at=updated_at WHERE id=$1",
        [original.jobId]
      )
      const before = await row("contract-source")
      const contract = {
        name: definition.name,
        version: definition.version,
        payload: definition.payload
      }
      const request = {
        expected: {
          jobId: original.jobId,
          state: "Dead" as const,
          lifecycleVersion: Number(before.lifecycle_version)
        },
        producer: {
          operation: "manual.contract",
          operationId: "contract-successor",
          slot: "replacement"
        }
      }
      const result = await Effect.runPromise(
        operatorJobs.withTransaction(() =>
          mode === "Redrive"
            ? operatorJobs.operators.redrive(contract, request)
            : operatorJobs.operators.correctedRedrive(contract, {
                ...request,
                payload: { invoiceId: "corrected" }
              })
        )
      )
      expect(result.inserted).toBe(true)
      expect(result.jobId).not.toBe(original.jobId)
      expect(await row("contract-source")).toEqual(before)
      const child = await row("contract-successor")
      expect(child).toMatchObject({
        queue: "retained-route",
        kind: contract.name,
        version: contract.version,
        policy: before.policy,
        source_job_id: original.jobId,
        redrive_kind: mode
      })
      const artifact = (
        await observer.query(
          "SELECT payload FROM jobs_fixture.task_artifacts WHERE job_id=$1",
          [result.jobId]
        )
      ).rows[0]
      expect(artifact.payload.toString("utf8")).toBe(
        JSON.stringify({ invoiceId: mode === "Redrive" ? "original" : "corrected" })
      )
    }
  )

  test("new production validates the single storage response budget without persisting incompatible jobs", async () => {
    await clear()
    const overflowPolicy = await Effect.runPromise(
      Policy.make({ leaseDuration: Duration.millis(Policy.maximumMillis) })
    )
    const overflow = Effect.runSync(
      Producer.make("admission.fixture").pipe(
        Producer.withSlot("generate", definition, { queue, policy: overflowPolicy })
      )
    )
    expect(
      await Effect.runPromise(
        jobs
          .withTransaction(() =>
            overflow.enqueue({
              slot: "generate",
              operationId: "admission-overflow",
              payload: { invoiceId: "same" }
            })
          )
          .pipe(Effect.result)
      )
    ).toMatchObject({ _tag: "Failure", failure: { _tag: "JobPolicyIncompatible" } })
    expect(await row("admission-overflow")).toBeUndefined()
    for (const reserve of [99, 100, 101]) {
      const configured = await Effect.runPromise(
        Policy.make({
          leaseDuration: Duration.millis(
            Policy.defaultPolicy.attemptTimeoutMillis + reserve
          )
        })
      )
      const route = Effect.runSync(
        Producer.make("admission.fixture").pipe(
          Producer.withSlot("generate", definition, { queue, policy: configured })
        )
      )
      for (const mode of ["ambient", "explicit", "standalone"] as const) {
        const operationId = `admission-${mode}-${reserve}`
        const input = {
          slot: "generate",
          operationId,
          payload: { invoiceId: "same" }
        } as const
        const produce: Effect.Effect<
          EnqueueResult,
          JobEnqueueError | JobPersistenceError | PostgreSqlError
        > =
          mode === "standalone"
            ? route
                .enqueueStandalone(input)
                .pipe(Effect.provideService(JobEnqueue, jobs.producer))
            : mode === "explicit"
              ? jobs.withTransaction((tx) => route.enqueueInTransaction(tx, input))
              : jobs.withTransaction(() => route.enqueue(input))
        const result = await Effect.runPromise(produce.pipe(Effect.result))
        if (reserve < 100) {
          expect(result).toMatchObject({
            _tag: "Failure",
            failure: { _tag: "JobPolicyIncompatible" }
          })
          expect(await row(operationId)).toBeUndefined()
        } else {
          expect(result).toMatchObject({ _tag: "Success", success: { _tag: "Inserted" } })
          expect((await row(operationId)).policy).toEqual(
            Schema.encodeSync(Policy.PersistedJobPolicy)(configured)
          )
        }
      }
    }
    expect(
      (await observer.query("SELECT count(*)::int AS count FROM jobs_fixture.tasks"))
        .rows[0].count
    ).toBe(6)
    expect(
      (
        await observer.query(
          "SELECT count(*)::int AS count FROM jobs_fixture.task_artifacts"
        )
      ).rows[0].count
    ).toBe(6)
  })

  test.each(["enqueue", "enqueueStandalone", "enqueueInTransaction"] as const)(
    "%s persists overrides and matching replays retain the first route, policy and artifact",
    async (method) => {
      await clear()
      const priority = Effect.runSync(Queue.make("billing-priority"))
      const selectable = Effect.runSync(
        Producer.make("billing.issue").pipe(
          Producer.withSlot("generate", definition, { queues: [queue, priority], policy })
        )
      )
      const configured = { ...policy, maxFinalizedAttempts: 7 }
      const produce = (
        command: Producer.Input<typeof selectable.slots, "generate">
      ): Effect.Effect<
        EnqueueResult,
        JobEnqueueError | JobPersistenceError | PostgreSqlError
      > =>
        method === "enqueueStandalone"
          ? selectable
              .enqueueStandalone(command)
              .pipe(Effect.provideService(JobEnqueue, jobs.producer))
          : method === "enqueue"
            ? jobs.withTransaction(() => selectable.enqueue(command))
            : jobs.withTransaction((tx) => selectable.enqueueInTransaction(tx, command))
      const first = await Effect.runPromise(
        produce({
          ...input("overrides", "same", 1),
          queue: priority.name,
          policy: configured
        })
      )
      const before = await row("overrides")
      expect(before.queue).toBe(priority.name)
      expect(before.policy).toEqual(
        Schema.encodeSync(Policy.PersistedJobPolicy)(configured)
      )
      const artifacts = await observer.query(
        "SELECT * FROM jobs_fixture.task_artifacts WHERE job_id=$1",
        [first.jobId]
      )
      // Both an omitted policy and a valid but admission-incompatible replacement
      // retain the first configuration instead of moving or revalidating old work.
      for (const command of [
        { ...input("overrides", "same", 2), queue: queue.name },
        {
          ...input("overrides", "same", 3),
          queue: queue.name,
          policy: {
            ...policy,
            leaseDurationMillis: policy.attemptTimeoutMillis + 1
          }
        }
      ]) {
        expect(await Effect.runPromise(produce(command))).toMatchObject({
          _tag: "AlreadyPresent",
          jobId: first.jobId
        })
        expect(await row("overrides")).toEqual(before)
        expect(
          (
            await observer.query(
              "SELECT * FROM jobs_fixture.task_artifacts WHERE job_id=$1",
              [first.jobId]
            )
          ).rows
        ).toEqual(artifacts.rows)
      }
      expect(await Effect.runPromise(jobs.store.claim(request()))).toMatchObject({
        _tag: "Empty"
      })
      expect(
        await Effect.runPromise(
          jobs.store.claim({
            queue: priority.name,
            supportedCatalog: [{ ...catalog, queue: priority.name }],
            leaseToken: randomUUID()
          })
        )
      ).toMatchObject({ _tag: "Claimed" })
    }
  )

  test("duplicate returns ID, preserves first payload/policy/availability; conflict aborts parent even when caught", async () => {
    await clear()
    const first = await enqueue("duplicate", "same", policy, 1)
    const changed = await Effect.runPromise(
      Policy.make({
        retry: Retry.fixed(Duration.seconds(5)).pipe(Retry.maxFinalizedAttempts(10))
      })
    )
    const before = await row("duplicate")
    const again = await enqueue("duplicate", "same", changed, 2)
    expect(again).toMatchObject({ _tag: "AlreadyPresent", jobId: first.jobId })
    expect(await row("duplicate")).toEqual(before)
    const incompatible = Effect.runSync(
      Producer.make(producer.operation).pipe(
        Producer.withSlot("generate", definition, {
          queue: Effect.runSync(Queue.make("billing-new-route")),
          policy: { ...changed, leaseDurationMillis: changed.attemptTimeoutMillis + 1 }
        })
      )
    )
    expect(
      await Effect.runPromise(
        jobs.withTransaction(() =>
          incompatible.enqueue({
            slot: "generate",
            operationId: "duplicate",
            payload: { invoiceId: "same" }
          })
        )
      )
    ).toMatchObject({ _tag: "AlreadyPresent", jobId: first.jobId })
    expect(await row("duplicate")).toEqual(before)
    const rerouted = Effect.runSync(
      Producer.make(producer.operation).pipe(
        Producer.withSlot("generate", definition, {
          queues: [Effect.runSync(Queue.make("billing-slow"))]
        })
      )
    )
    const movedRetry = await Effect.runPromise(
      jobs.withTransaction(() =>
        rerouted.enqueue({
          slot: "generate",
          operationId: "duplicate",
          payload: { invoiceId: "same" },
          availableAt: DateTime.makeUnsafe(3),
          queue: "billing-slow",
          policy: changed
        })
      )
    )
    expect(movedRetry).toMatchObject({ _tag: "AlreadyPresent", jobId: first.jobId })
    expect(await row("duplicate")).toEqual(before)
    await expect(
      Effect.runPromise(
        adapter.applicationTransaction((handle) =>
          jobs.joinTransaction(handle, (tx) =>
            Effect.gen(function* () {
              yield* handle.query("INSERT INTO jobs_fixture.invoices VALUES ('conflict')")
              yield* producer
                .enqueueInTransaction(tx, input("duplicate", "different"))
                .pipe(Effect.catchTags({ JobIntegrityConflict: () => Effect.void }))
            })
          )
        )
      )
    ).rejects.toMatchObject({
      _tag: "PostgreSqlFailure",
      commitKnowledge: "NotCommitted"
    })
    expect(
      (await observer.query("SELECT * FROM jobs_fixture.invoices WHERE id='conflict'"))
        .rows
    ).toHaveLength(0)
    expect(await row("duplicate")).toEqual(before)
  })
  test("concurrent duplicates converge; concurrent semantic conflict rolls back one producer", async () => {
    await clear()
    const results = await Promise.all(Array.from({ length: 4 }, () => enqueue("race")))
    expect(new Set(results.map((r) => r.jobId)).size).toBe(1)
    expect(results.filter((r) => r._tag === "Inserted")).toHaveLength(1)
    const exits = await Promise.all(
      ["a", "b"].map((v) =>
        Effect.runPromise(
          Effect.exit(
            jobs.withTransaction((tx) =>
              producer.enqueueInTransaction(tx, input("conflicting-race", v))
            )
          )
        )
      )
    )
    expect(exits.filter(Exit.isSuccess)).toHaveLength(1)
    expect(exits.filter(Exit.isFailure)).toHaveLength(1)
  })
  test("concurrent producer routing changes converge without changing the winner's route", async () => {
    await clear()
    const routes = [queue, Effect.runSync(Queue.make("billing-slow"))] as const
    const selectable = Effect.runSync(
      Producer.make("billing.issue").pipe(
        Producer.withSlot("generate", definition, { queues: routes, policy })
      )
    )
    const results = await Promise.all(
      routes.map((route) =>
        Effect.runPromise(
          jobs.withTransaction(() =>
            selectable.enqueue({
              slot: "generate",
              operationId: "routing-race",
              payload: { invoiceId: "same" },
              queue: route.name,
              availableAt: DateTime.makeUnsafe(route === queue ? 1 : 2),
              policy: { ...policy, maxFinalizedAttempts: route === queue ? 3 : 7 }
            })
          )
        )
      )
    )
    expect(new Set(results.map((result) => result.jobId)).size).toBe(1)
    expect(results.filter((result) => result._tag === "Inserted")).toHaveLength(1)
    const winner = results.findIndex((result) => result._tag === "Inserted")
    const before = await row("routing-race")
    expect(before.queue).toBe(routes[winner]!.name)
    expect(before.policy).toEqual(
      Schema.encodeSync(Policy.PersistedJobPolicy)({
        ...policy,
        maxFinalizedAttempts: winner === 0 ? 3 : 7
      })
    )
    expect(Number(before.initial_available_at)).toBe(winner === 0 ? 1 : 2)
    const artifacts = await observer.query(
      "SELECT * FROM jobs_fixture.task_artifacts WHERE job_id=$1",
      [results[0]!.jobId]
    )
    for (const route of routes) {
      expect(
        await Effect.runPromise(
          jobs.withTransaction(() =>
            selectable.enqueue({
              slot: "generate",
              operationId: "routing-race",
              payload: { invoiceId: "same" },
              queue: route.name
            })
          )
        )
      ).toMatchObject({ _tag: "AlreadyPresent", jobId: results[0]!.jobId })
    }
    expect(await row("routing-race")).toEqual(before)
    expect(
      (
        await observer.query(
          "SELECT * FROM jobs_fixture.task_artifacts WHERE job_id=$1",
          [results[0]!.jobId]
        )
      ).rows
    ).toEqual(artifacts.rows)
  })
  test("omitted availability comes from database time; future/unsupported tuples remain untouched", async () => {
    await clear()
    const before = Number(
      (
        await observer.query(
          "SELECT floor(extract(epoch FROM clock_timestamp())*1000)::bigint AS n"
        )
      ).rows[0].n
    )
    await enqueue("db-time")
    const after = Number(
      (
        await observer.query(
          "SELECT floor(extract(epoch FROM clock_timestamp())*1000)::bigint AS n"
        )
      ).rows[0].n
    )
    expect(Number((await row("db-time")).available_at)).toBeGreaterThanOrEqual(before)
    expect(Number((await row("db-time")).available_at)).toBeLessThanOrEqual(after)
    await enqueue("future", "future", policy, after + 100000)
    await observer.query(
      "UPDATE jobs_fixture.tasks SET version=2 WHERE operation_id='db-time'"
    )
    expect(await Effect.runPromise(jobs.store.claim(request()))).toEqual({
      _tag: "Empty"
    })
    expect((await row("db-time")).state).toBe("Pending")
    expect((await row("future")).state).toBe("Pending")
  })
  test("concurrent SKIP LOCKED claims are distinct and do not increment attempts", async () => {
    await clear()
    await Promise.all(["claim-a", "claim-b", "claim-c"].map((id) => enqueue(id)))
    const results = await Promise.all([claim(), claim(), claim()])
    expect(new Set(results.map((c) => c.ownership.jobId)).size).toBe(3)
    expect(
      results.every(
        (c) => c.snapshot.finalizedAttempts === 0 && c.snapshot.lifecycleVersion === 1
      )
    ).toBe(true)
  })
  test("a separately held head-row lock is actually skipped instead of waited on", async () => {
    await clear()
    const head = await enqueue("locked-head", "locked-head", policy, 1)
    const other = await enqueue("unlocked-next", "unlocked-next", policy, 2)
    const client = await observer.connect()
    try {
      await client.query("BEGIN")
      await client.query("SELECT id FROM jobs_fixture.tasks WHERE id=$1 FOR UPDATE", [
        head.jobId
      ])
      expect((await claim()).ownership.jobId).toBe(other.jobId)
      expect((await row("locked-head")).state).toBe("Pending")
    } finally {
      await client.query("ROLLBACK")
      client.release()
    }
  })
  test("due equality and immediate neighbors use one genuine PostgreSQL-time snapshot", async () => {
    for (const delta of [-1, 0, 1]) {
      await clear()
      const inserted = await enqueue(
        `due-${delta}`,
        `due-${delta}`,
        policy,
        Policy.maximumMillis
      )
      let sampled = 0
      const controlled: ApplicationAdapter = {
        ...adapter,
        ownedTransaction: (body) =>
          adapter.ownedTransaction((query) =>
            body({
              query: (sql, values) =>
                query.query(sql, values).pipe(
                  Effect.tap((rows) => {
                    if (sql.includes(" AS now") && sampled === 0) {
                      sampled = Number(rows[0]?.now)
                      // Fixture DML only, after the production time read and before selection.
                      // Neither the production SQL nor the clock result is replaced or mocked.
                      return query.query(
                        "UPDATE jobs_fixture.tasks SET available_at=$2 WHERE id=$1",
                        [inserted.jobId, sampled + delta]
                      )
                    }
                    return Effect.void
                  })
                )
            })
          )
      }
      const timeJobs = await Effect.runPromise(
        Jobs.make({ ...mapping, operationResponseBudget: Duration.millis(100) }).pipe(
          Effect.provideService(PostgreSqlApplication, controlled)
        )
      )
      const result = await Effect.runPromise(timeJobs.store.claim(request()))
      expect(result._tag).toBe(delta <= 0 ? "Claimed" : "Empty")
      expect(sampled).toBeGreaterThan(0)
      boundaries.push({
        operation: "due",
        expiry: sampled + delta,
        dbNow: sampled,
        delta
      })
    }
  })
  test("actual expiry equality and neighbors reject/accept the exact same owner without a fake clock", async () => {
    const observed = new Set<number>()
    let lag = 2
    for (let i = 0; i < 90 && observed.size < 3; i++) {
      await clear()
      await enqueue(`expiry-boundary-${i}`)
      const claimed = await claim()
      const setup = await serverNow()
      const target = [-1, 0, 1][i % 3]!
      const expiry = setup + lag + target
      await observer.query(
        "UPDATE jobs_fixture.tasks SET lease_expires_at=$2 WHERE id=$1",
        [claimed.ownership.jobId, expiry]
      )
      const before = { ...claimed.snapshot, leaseExpiresAt: expiry }
      const ownership = { ...claimed.ownership, leaseExpiresAt: expiry }
      let now = 0
      const measured: ApplicationAdapter = {
        ...adapter,
        ownedTransaction: (body) =>
          adapter.ownedTransaction((query) =>
            body({
              query: (sql, values) =>
                query.query(sql, values).pipe(
                  Effect.tap((rows) =>
                    Effect.sync(() => {
                      if (sql.includes(" AS now")) {
                        now = Number(rows[0]?.now)
                      }
                    })
                  )
                )
            })
          )
      }
      const measuredJobs = await Effect.runPromise(
        Jobs.make({ ...mapping, operationResponseBudget: Duration.millis(100) }).pipe(
          Effect.provideService(PostgreSqlApplication, measured)
        )
      )
      const exit = await Effect.runPromiseExit(
        measuredJobs.store.finalize({
          ownership,
          before,
          finalization: { _tag: "Complete" }
        })
      )
      const delta = expiry - now
      expect(now).toBeGreaterThan(0)
      expect(Exit.isSuccess(exit)).toBe(delta > 0)
      if (delta >= -1 && delta <= 1) {
        observed.add(delta)
        boundaries.push({ operation: "expiry", expiry, dbNow: now, delta })
      }
      lag = Math.max(0, now - setup)
    }
    // Finite observation budget; inability to observe any exact neighbor is FAIL,
    // not a skipped timing test. Clock SQL/results are entirely unmodified.
    expect([...observed].sort((a, b) => a - b)).toEqual([-1, 0, 1])
  }, 30000)
  test("expiry recovery equality and neighbors use the genuine selection snapshot", async () => {
    for (const delta of [-1, 0, 1]) {
      await clear()
      await enqueue(`recovery-boundary-${delta}`)
      const claimed = await claim()
      let sampled = 0
      const controlled: ApplicationAdapter = {
        ...adapter,
        ownedTransaction: (body) =>
          adapter.ownedTransaction((query) =>
            body({
              query: (sql, values) =>
                query.query(sql, values).pipe(
                  Effect.tap((rows) => {
                    if (sql.includes(" AS now") && sampled === 0) {
                      sampled = Number(rows[0]?.now)
                      return query.query(
                        "UPDATE jobs_fixture.tasks SET lease_expires_at=$2 WHERE id=$1",
                        [claimed.ownership.jobId, sampled + delta]
                      )
                    }
                    return Effect.void
                  })
                )
            })
          )
      }
      const controlledJobs = await make(controlled)
      expect(
        await Effect.runPromise(controlledJobs.store.recoverExpired(queue.name, 1))
      ).toBe(delta <= 0 ? 1 : 0)
      expect((await row(`recovery-boundary-${delta}`)).state).toBe(
        delta <= 0 ? "Pending" : "Active"
      )
      boundaries.push({
        operation: "recovery",
        expiry: sampled + delta,
        dbNow: sampled,
        delta
      })
    }
  })
  test("lease reserve equality and neighbors reconcile using actual PostgreSQL time", async () => {
    const observed = new Set<number>()
    let lag = 2
    for (let i = 0; i < 90 && observed.size < 3; i++) {
      await clear()
      await enqueue(`reserve-boundary-${i}`)
      const claimed = await claim()
      const setup = await serverNow()
      const target = [-1, 0, 1][i % 3]!
      const reserve = claimed.snapshot.policy.attemptTimeoutMillis + 100
      const expiry = setup + reserve + lag + target
      await observer.query(
        "UPDATE jobs_fixture.tasks SET lease_expires_at=$2 WHERE id=$1",
        [claimed.ownership.jobId, expiry]
      )
      let now = 0
      const measured: ApplicationAdapter = {
        ...adapter,
        ownedTransaction: (body) =>
          adapter.ownedTransaction((query) =>
            body({
              query: (sql, values) =>
                query.query(sql, values).pipe(
                  Effect.tap((rows) =>
                    Effect.sync(() => {
                      if (sql.includes(" AS db_now")) {
                        now = Number(rows[0]?.db_now)
                      }
                    })
                  )
                )
            })
          )
      }
      const measuredJobs = await make(measured)
      const result = await Effect.runPromise(
        measuredJobs.store.reconcileClaim(claimed.ownership.leaseToken)
      )
      const delta = expiry - now - reserve
      expect(now).toBeGreaterThan(0)
      expect(result._tag).toBe(delta >= 0 ? "Owned" : "InsufficientLease")
      if (delta >= -1 && delta <= 1) {
        observed.add(delta)
        boundaries.push({ operation: "reserve", expiry, dbNow: now, delta })
      }
      lag = Math.max(0, now - setup)
    }
    expect([...observed].sort((a, b) => a - b)).toEqual([-1, 0, 1])
  }, 30000)
  test("retryBefore equality and neighbors preserve the exact persisted scheduling rule", async () => {
    const observed = new Set<number>()
    let lag = 2
    for (let i = 0; i < 90 && observed.size < 3; i++) {
      await clear()
      await enqueue(`retry-boundary-${i}`)
      const claimed = await claim()
      const setup = await serverNow()
      const target = [-1, 0, 1][i % 3]!
      const retryBefore =
        setup + claimed.snapshot.policy.retrySchedule.delayMillis + lag + target
      let now = 0
      const measured: ApplicationAdapter = {
        ...adapter,
        ownedTransaction: (body) =>
          adapter.ownedTransaction((query) =>
            body({
              query: (sql, values) =>
                query.query(sql, values).pipe(
                  Effect.tap((rows) =>
                    Effect.sync(() => {
                      if (sql.includes(" AS now")) {
                        now = Number(rows[0]?.now)
                      }
                    })
                  )
                )
            })
          )
      }
      const measuredJobs = await make(measured)
      await Effect.runPromise(
        measuredJobs.store.finalize({
          ownership: claimed.ownership,
          before: claimed.snapshot,
          finalization: {
            _tag: "Retry",
            code: FailureCodes.define({ value: "temporary" }).value,
            retryBefore
          }
        })
      )
      const next = now + claimed.snapshot.policy.retrySchedule.delayMillis
      const delta = retryBefore - next
      expect(now).toBeGreaterThan(0)
      expect((await row(`retry-boundary-${i}`)).state).toBe(
        delta <= 0 ? "Dead" : "RetryScheduled"
      )
      if (delta >= -1 && delta <= 1) {
        observed.add(delta)
        boundaries.push({
          operation: "retryNotAfter",
          expiry: retryBefore,
          dbNow: now,
          delta
        })
      }
      lag = Math.max(0, now - setup)
    }
    expect([...observed].sort((a, b) => a - b)).toEqual([-1, 0, 1])
  }, 30000)
  test("stale/expired owner cannot finalize; bounded recovery changes version and respects stall limits", async () => {
    await clear()
    await enqueue("expired")
    const first = await claim()
    await observer.query("UPDATE jobs_fixture.tasks SET lease_expires_at=1 WHERE id=$1", [
      first.ownership.jobId
    ])
    await expect(finish(first)).rejects.toMatchObject({ _tag: "JobOwnershipLost" })
    expect(await Effect.runPromise(jobs.store.recoverExpired(queue.name, 1))).toBe(1)
    const recovered = await row("expired")
    expect(recovered.state).toBe("Pending")
    expect(Number(recovered.stalled_count)).toBe(1)
    const second = await claim()
    await expect(finish(first)).rejects.toMatchObject({ _tag: "JobOwnershipLost" })
    await observer.query("UPDATE jobs_fixture.tasks SET lease_expires_at=1 WHERE id=$1", [
      second.ownership.jobId
    ])
    expect(await Effect.runPromise(jobs.store.recoverExpired(queue.name, 1))).toBe(1)
    expect(await row("expired")).toMatchObject({
      state: "Dead",
      last_failure_code: "stall_limit_exceeded"
    })
  })
  test("retry delay is durable, uses first stored policy and attempt limit terminates", async () => {
    await clear()
    await enqueue(
      "retry",
      "retry",
      await Effect.runPromise(
        Policy.make({
          retry: Retry.fixed(Duration.millis(10000)).pipe(Retry.maxFinalizedAttempts(2))
        })
      )
    )
    const first = await claim()
    await finish(first, {
      _tag: "Retry",
      code: FailureCodes.define({ value: "temporary" }).value
    })
    const stored = await row("retry")
    expect(stored.state).toBe("RetryScheduled")
    expect(Number(stored.available_at) - Number(stored.updated_at)).toBe(10000)
    expect(Number(stored.attempts_made)).toBe(1)
    expect(await Effect.runPromise(jobs.store.claim(request()))).toEqual({
      _tag: "Empty"
    })
    await observer.query(
      "UPDATE jobs_fixture.tasks SET available_at=1 WHERE operation_id='retry'"
    )
    await finish(await claim(), {
      _tag: "Retry",
      code: FailureCodes.define({ value: "temporary" }).value
    })
    expect(await row("retry")).toMatchObject({ state: "Dead" })
    expect(Number((await row("retry")).attempts_made)).toBe(2)
  })
  test("exponential jitter persists the selected time across jobs recreation and uncertain COMMIT", async () => {
    await clear()
    const configured = await Effect.runPromise(
      Policy.make({
        retry: Retry.exponential(Duration.seconds(10)).pipe(
          Retry.capped(Duration.minutes(1)),
          Retry.jittered(),
          Retry.maxFinalizedAttempts(5)
        )
      })
    )
    await enqueue("backoff", "backoff", configured)
    // Matching production replay keeps the first policy, not new deployment defaults.
    await enqueue("backoff", "backoff", Policy.defaultPolicy)
    let claimed = await claim()
    expect(claimed.snapshot.policy).toEqual(configured)
    for (const expectedDelay of [10000, 20000, 40000, 54000]) {
      const command = Lifecycle.JobFinalizations.Retry({
        code: FailureCodes.define({ temporary: "temporary" }).temporary,
        jitterSample: 0.5
      })
      const finalizationRequest = {
        ownership: claimed.ownership,
        before: claimed.snapshot,
        finalization: command
      }
      // Inject only a lost response after the real owned transaction committed.
      const responseLost = await make({
        ...adapter,
        ownedTransaction: (body) =>
          adapter
            .ownedTransaction(body)
            .pipe(
              Effect.flatMap(() =>
                Effect.fail(new PostgreSqlFailure({ commitKnowledge: "Unknown" }))
              )
            )
      })
      expect(
        (await Effect.runPromise(responseLost.store.finalize(finalizationRequest)))._tag
      ).toBe("Unknown")
      const stored = await row("backoff")
      expect(stored.state).toBe("RetryScheduled")
      expect(Number(stored.available_at) - Number(stored.updated_at)).toBe(expectedDelay)
      const restarted = await make(adapter)
      expect(
        (
          await Effect.runPromise(
            restarted.store.reconcileFinalization(finalizationRequest)
          )
        )._tag
      ).toBe("Unknown")
      expect((await row("backoff")).available_at).toBe(stored.available_at)
      expect((await Effect.runPromise(restarted.store.claim(request())))._tag).toBe(
        "Empty"
      )
      // Advance only this owned fixture's due time; don't wait minutes in real time.
      await observer.query(
        "UPDATE jobs_fixture.tasks SET available_at=1 WHERE operation_id='backoff'"
      )
      claimed = await claim()
    }
    await finish(claimed)
    expect((await row("backoff")).state).toBe("Completed")
  })
  test("PostgreSQL rejects duplicate schema-wide custom index names; library owns no automatic migration", async () => {
    const name = `${Tables.indexPrefix(mapping)}_due`
    await expect(
      admin.query(`CREATE INDEX "${name}" ON jobs_fixture.tasks (state)`)
    ).rejects.toMatchObject({ code: "42P07" })
  })
  test("persisted 128-character historic failure codes decode without current catalog membership", async () => {
    await clear()
    await enqueue("historic-code")
    const code = "x".repeat(128)
    await observer.query(
      "UPDATE jobs_fixture.tasks SET last_failure_code=$1 WHERE operation_id='historic-code'",
      [code]
    )
    const historical = await claim()
    expect(historical.snapshot.lastFailureCode).toBe(code)
    await clear()
    await enqueue("oversized-code")
    await observer.query(
      "UPDATE jobs_fixture.tasks SET last_failure_code=$1 WHERE operation_id='oversized-code'",
      ["x".repeat(129)]
    )
    await Effect.runPromise(jobs.store.claim(request()))
    expect(await row("oversized-code")).toMatchObject({
      state: "Isolated",
      last_failure_code: "invalid_artifact"
    })
  })
  test("malformed payload stays untrusted, is isolated without poisoning the next claim", async () => {
    await clear()
    const inserted = await enqueue("malformed")
    await enqueue("healthy")
    await observer.query("UPDATE jobs_fixture.tasks SET available_at=1 WHERE id=$1", [
      inserted.jobId
    ])
    await observer.query(
      "UPDATE jobs_fixture.task_artifacts SET payload=convert_to('{','UTF8') WHERE job_id=$1",
      [inserted.jobId]
    )
    let dispatched = 0
    await runWorker(() =>
      Effect.sync(() => {
        dispatched++
      })
    )
    expect(dispatched).toBe(0)
    expect((await claim()).prepared).toBeDefined()
    expect(await row("malformed")).toMatchObject({ state: "Isolated" })
  })
  test("unknown claim/finalize/release before and after durable COMMIT never blind-replay", async () => {
    for (const fault of ["before-send", "after-durable"] as const) {
      await clear()
      await enqueue(`fault-${fault}`)
      let remaining = 1
      const faulted = await make(
        Adapter.make(source, () => (remaining-- > 0 ? fault : undefined))
      )
      const token = randomUUID()
      expect(await Effect.runPromise(faulted.store.claim(request(token)))).toEqual({
        _tag: "Unknown"
      })
      const reconciled = await Effect.runPromise(jobs.store.reconcileClaim(token))
      expect(reconciled._tag).toBe(fault === "after-durable" ? "Owned" : "NotOwned")
      const claimed = reconciled._tag === "Owned" ? reconciled.claim : await claim()
      remaining = 1
      expect(
        await Effect.runPromise(
          faulted.store.finalize({
            ownership: claimed.ownership,
            before: claimed.snapshot,
            finalization: { _tag: "Complete" }
          })
        )
      ).toEqual({ _tag: "Unknown" })
      const read = await Effect.runPromise(
        jobs.store.reconcileFinalization({
          ownership: claimed.ownership,
          before: claimed.snapshot,
          finalization: { _tag: "Complete" }
        })
      )
      expect(read._tag).toBe(fault === "after-durable" ? "Applied" : "StillOwned")
      await clear()
      await enqueue(`release-${fault}`)
      const released = await claim()
      remaining = 1
      expect(
        await Effect.runPromise(
          faulted.store.release(released.ownership, "BeforeExecution")
        )
      ).toEqual({ _tag: "Unknown" })
      expect((await row(`release-${fault}`)).state).toBe(
        fault === "after-durable" ? "Pending" : "Active"
      )
    }
  })
  test("unknown recovery/cleanup are explicit errors, not fabricated counts or replay", async () => {
    for (const fault of ["before-send", "after-durable"] as const) {
      await clear()
      await enqueue(`recovery-${fault}`)
      const claimed = await claim()
      await observer.query(
        "UPDATE jobs_fixture.tasks SET lease_expires_at=1 WHERE id=$1",
        [claimed.ownership.jobId]
      )
      let remaining = 1
      const faulted = await make(
        Adapter.make(source, () => (remaining-- > 0 ? fault : undefined))
      )
      await expect(
        Effect.runPromise(faulted.store.recoverExpired(queue.name, 1))
      ).rejects.toMatchObject({ _tag: "PostgreSqlFailure", commitKnowledge: "Unknown" })
      expect(Number((await row(`recovery-${fault}`)).stalled_count)).toBe(
        fault === "after-durable" ? 1 : 0
      )
      await clear()
      await enqueue(`cleanup-${fault}`)
      await finish(await claim())
      // Age both timestamps: SQL filters on cleanup_at and the lifecycle check
      // derives the same deadline from completed_at and the stored policy.
      const aged = await observer.query(
        `UPDATE jobs_fixture.tasks
         SET completed_at = completed_at - 60000, cleanup_at = cleanup_at - 60000
         WHERE operation_id = $1 AND state = 'Completed'
         RETURNING completed_at, cleanup_at`,
        [`cleanup-${fault}`]
      )
      expect(aged.rowCount).toBe(1)
      const deadline = Number(aged.rows[0].cleanup_at)
      expect(deadline).toBe(Number(aged.rows[0].completed_at) + 1)
      expect(deadline).toBeLessThan(await serverNow())
      remaining = 1
      await expect(Effect.runPromise(faulted.cleanup.cleanup(1))).rejects.toMatchObject({
        _tag: "PostgreSqlFailure",
        commitKnowledge: "Unknown"
      })
      expect(remaining).toBe(0)
      if (fault === "after-durable") {
        expect(await row(`cleanup-${fault}`)).toBeUndefined()
      } else {
        expect(await row(`cleanup-${fault}`)).toMatchObject({ state: "Completed" })
      }
    }
  })
  test("cleanup is bounded and excludes Pending/Active/Isolated/Forever with payload cascade", async () => {
    await clear()
    await enqueue(
      "forever",
      "forever",
      await Effect.runPromise(Policy.make({ completedRetention: Duration.infinity }))
    )
    await finish(await claim())
    await enqueue("complete-a")
    await finish(await claim())
    await enqueue("complete-b")
    await finish(await claim())
    await enqueue("isolated")
    const c = await claim()
    await Effect.runPromise(
      jobs.store.finalize({
        ownership: c.ownership,
        before: c.snapshot,
        finalization: {
          _tag: "Isolate",
          code: FailureCodes.define({ value: "invalid_artifact" }).value
        }
      })
    )
    await enqueue("active")
    await claim()
    await enqueue("pending")
    expect(await Effect.runPromise(jobs.cleanup.cleanup(1))).toBe(1)
    expect(await Effect.runPromise(jobs.cleanup.cleanup(500))).toBe(1)
    expect(
      (
        await observer.query(
          "SELECT operation_id FROM jobs_fixture.tasks ORDER BY operation_id"
        )
      ).rows.map((r) => r.operation_id)
    ).toEqual(["active", "forever", "isolated", "pending"])
    expect(
      (await observer.query("SELECT count(*)::int AS n FROM jobs_fixture.task_artifacts"))
        .rows[0].n
    ).toBe(4)
  })
  test("explicit scoped handles expire; foreign source rejected without borrowing; store rejects joined owner", async () => {
    await clear()
    let saved:
      | JobsTransaction<
          import("../../src/postgresql/PostgreSqlTransaction.js").PostgreSqlError
        >
      | undefined
    await Effect.runPromise(
      adapter.applicationTransaction((handle) =>
        jobs.joinTransaction(handle, (tx) =>
          Effect.sync(() => {
            saved = tx
          })
        )
      )
    )
    await expect(
      Effect.runPromise(
        producer.enqueueInTransaction(saved!, input("expired-capability"))
      )
    ).rejects.toMatchObject({ _tag: "JobsTransactionClosed" })
    const foreign = Adapter.make(App.source(pool))
    const other = await make(foreign)
    const before = source.counters.borrows
    await expect(
      Effect.runPromise(
        adapter.applicationTransaction((handle) =>
          other.joinTransaction(handle, () => Effect.void)
        )
      )
    ).rejects.toMatchObject({ _tag: "PostgreSqlInvalidHandle", reason: "foreign-source" })
    expect(source.counters.borrows - before).toBe(1)
    await expect(
      Effect.runPromise(adapter.applicationTransaction(() => jobs.store.claim(request())))
    ).rejects.toMatchObject({
      _tag: "PostgreSqlInvalidHandle",
      reason: "active-transaction"
    })
    await expect(
      Effect.runPromise(App.transaction(source, () => jobs.store.claim(request())))
    ).rejects.toMatchObject({
      _tag: "PostgreSqlInvalidHandle",
      reason: "active-transaction"
    })
  })
  test("invalid requests dispatch no mutation and held pools fail finitely", async () => {
    const before = source.counters.borrows
    await expect(
      Effect.runPromise(jobs.store.claim({ ...request(), supportedCatalog: [] }))
    ).rejects.toMatchObject({ _tag: "JobStoreProtocolError" })
    await expect(
      Effect.runPromise(jobs.store.recoverExpired(queue.name, 501))
    ).rejects.toMatchObject({ _tag: "JobStoreProtocolError" })
    expect(source.counters.borrows).toBe(before)
    const clients = await Promise.all(Array.from({ length: 4 }, () => pool.connect()))
    try {
      await expect(enqueue("exhaustion")).rejects.toBeInstanceOf(PostgreSqlFailure)
    } finally {
      clients.forEach((c) => c.release())
    }
    expect(pool.waitingCount).toBe(0)
  })
  test("interruption preserves caller interruption and rolls back domain+job writes", async () => {
    await clear()
    const sqlBefore = source.counters.sql.length
    const { exit, interruptor } = await Effect.runPromise(
      Effect.gen(function* () {
        const ready = yield* Deferred.make<void>()
        const fiber = yield* adapter
          .applicationTransaction((handle) =>
            jobs.joinTransaction(handle, (tx) =>
              Effect.gen(function* () {
                yield* handle.query(
                  "INSERT INTO jobs_fixture.invoices VALUES ('interrupted')"
                )
                yield* producer.enqueueInTransaction(tx, input("interrupted"))
                yield* Deferred.succeed(ready, undefined)
                return yield* Effect.never
              })
            )
          )
          .pipe(Effect.forkChild)
        yield* Deferred.await(ready)
        const interruptor = yield* Effect.fiberId
        yield* Fiber.interrupt(fiber)
        return { exit: yield* Fiber.await(fiber), interruptor }
      })
    )
    if (Exit.isSuccess(exit)) {
      throw new Error("Expected the joined transaction to be interrupted")
    }
    expect(exit.cause.reasons).toEqual([Cause.makeInterruptReason(interruptor)])
    expect(
      source.counters.sql
        .slice(sqlBefore)
        .filter((text) => /^(COMMIT|ROLLBACK)$/.test(text))
    ).toEqual(["ROLLBACK"])
    const durable = await observer.query(`SELECT
      (SELECT count(*)::int FROM jobs_fixture.invoices) AS invoices,
      (SELECT count(*)::int FROM jobs_fixture.tasks) AS jobs,
      (SELECT count(*)::int FROM jobs_fixture.task_artifacts) AS payloads`)
    expect(durable.rows).toEqual([{ invoices: 0, jobs: 0, payloads: 0 }])
  })
})
