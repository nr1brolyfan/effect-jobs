import { randomUUID } from "node:crypto"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { DateTime, Duration, Effect, Schema } from "effect"
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test
} from "vitest"
import type { PreparedJob } from "../../src/JobContract.js"
import * as Job from "../../src/Job.js"
import * as Lifecycle from "../../src/JobLifecycle.js"
import * as Policy from "../../src/JobPolicy.js"
import * as Producer from "../../src/JobProducer.js"
import * as Queue from "../../src/JobQueue.js"
import * as Jobs from "../../src/postgresql/PostgreSqlJobs.js"
import * as PostgreSqlSchema from "../../src/postgresql/PostgreSqlSchema.js"
import {
  PostgreSqlFailure,
  PostgreSqlApplication,
  type ApplicationAdapter
} from "../../src/postgresql/PostgreSqlTransaction.js"
import * as Repeatable from "../../src/postgresql/internal/Repeatable.js"
import * as App from "../qualification/d6-pg/ApplicationTransactions.js"
import { Pool } from "../qualification/d6-pg/PgDriver.js"
import { readQualificationResource } from "../qualification/Resource.mjs"
import * as Adapter from "./Adapter.js"

const resource = process.env.D6_RESOURCE_DIRECTORY
const mapping = PostgreSqlSchema.tables({ schema: "repeatable_fixture" })
const { jobs, payloads } = PostgreSqlSchema.relations(mapping)
const schedules = PostgreSqlSchema.repeatableRelation(mapping)
const occurrences = PostgreSqlSchema.repeatableOccurrencesRelation(mapping)
const prepared: PreparedJob = {
  catalog: { queue: "maintenance", name: "refresh", version: 1 },
  producer: { operation: "maintenance.refresh", operationId: "unused", slot: "refresh" },
  policy: Policy.defaultPolicy,
  encoded: {
    formatVersion: 1,
    payloadBytes: new TextEncoder().encode('"refresh"'),
    semanticProjectionBytes: new TextEncoder().encode('"refresh"')
  }
}

describe.skipIf(resource === undefined)("repeatable ticks on real PostgreSQL", () => {
  let pool: Pool
  let adapter: ApplicationAdapter

  const tick = (app = adapter) =>
    Repeatable.makeTick({ mapping, adapter: app, operationResponseBudgetMillis: 100 })
  const register = () =>
    Repeatable.makeRegister({ mapping, adapter, operationResponseBudgetMillis: 100 })
  const due = () =>
    Repeatable.makeDue({ mapping, adapter, operationResponseBudgetMillis: 100 })
  const makeJobs = () =>
    Effect.runPromise(
      Jobs.make({ ...mapping, operationResponseBudget: Duration.millis(100) }).pipe(
        Effect.provideService(PostgreSqlApplication, adapter)
      )
    )
  const migrate = () => pool.query(PostgreSqlSchema.repeatableMigration(mapping))

  const definition = {
    key: "refresh",
    firstTickAt: DateTime.makeUnsafe(1),
    every: Duration.minutes(1)
  }
  const seed = async (template = prepared) => {
    await migrate()
    const registered = await Effect.runPromise(register()(definition, template))
    return {
      key: definition.key,
      ...registered,
      nextTickAt: DateTime.toEpochMillis(definition.firstTickAt)
    }
  }

  const selectJobs = async () => (await pool.query(`SELECT * FROM ${jobs}`)).rows
  const cursor = async () =>
    (await pool.query(`SELECT next_tick_at::text FROM ${schedules}`)).rows[0]
      ?.next_tick_at

  const openPool = () => {
    const ownership = readQualificationResource(resource!)
    const env = Object.fromEntries(
      readFileSync(join(resource!, "postgres.env"), "utf8")
        .trim()
        .split("\n")
        .map((line) => line.split("="))
    )
    return new Pool({
      host: "127.0.0.1",
      port: Number(ownership.ports["5432/tcp"][0].HostPort),
      user: env.POSTGRES_USER,
      password: env.POSTGRES_PASSWORD,
      database: env.POSTGRES_DB,
      connectionTimeoutMillis: 2000,
      statement_timeout: 5000,
      max: 4
    })
  }
  beforeAll(() => {
    pool = openPool()
    adapter = Adapter.make(App.source(pool))
  })
  beforeEach(async () => {
    await pool.query(`CREATE SCHEMA "${mapping.schema}"`)
    await pool.query(PostgreSqlSchema.migration(mapping))
  })
  afterEach(async () => {
    await pool.query(`DROP SCHEMA IF EXISTS "${mapping.schema}" CASCADE`)
  })
  afterAll(async () => {
    await pool?.end()
  })

  test("competing ticks share one cursor and materialize only one occurrence", async () => {
    const candidate = await seed()
    const results = await Promise.all([
      Effect.runPromise(tick()(candidate)),
      Effect.runPromise(tick()(candidate))
    ])
    const committed = results.filter((result) => result !== undefined)
    expect(committed).toHaveLength(1)
    const result = committed[0]!
    expect(result.nextTickAt).toBe(result.scheduledAt + 60_000)
    expect((result.scheduledAt - 1) % 60_000).toBe(0)
    expect(await cursor()).toBe(String(result.nextTickAt))
    expect(await selectJobs()).toMatchObject([
      {
        id: result.jobId,
        operation_id: `repeatable/${candidate.generation}/${result.scheduledAt}`
      }
    ])
  })

  test("an enqueue failure leaves the cursor unchanged", async () => {
    const candidate = await seed()
    await pool.query(`ALTER TABLE ${payloads} ADD CHECK (false)`)
    await expect(Effect.runPromise(tick()(candidate))).rejects.toBeDefined()
    expect(await cursor()).toBe("1")
    expect(await selectJobs()).toHaveLength(0)
  })

  test("a cursor write failure rolls back both the job and its payload", async () => {
    const candidate = await seed()
    await pool.query(`ALTER TABLE ${schedules} ADD CHECK (next_tick_at = 1)`)
    await expect(Effect.runPromise(tick()(candidate))).rejects.toBeDefined()
    expect(await cursor()).toBe("1")
    expect(await selectJobs()).toHaveLength(0)
    expect((await pool.query(`SELECT * FROM ${payloads}`)).rows).toHaveLength(0)
    expect((await pool.query(`SELECT * FROM ${occurrences}`)).rows).toHaveLength(0)
  })

  test("an occurrence metadata write failure leaves no job, payload or cursor update", async () => {
    const candidate = await seed()
    await pool.query(`ALTER TABLE ${occurrences} ADD CHECK (false)`)
    await expect(Effect.runPromise(tick()(candidate))).rejects.toBeDefined()
    expect(await cursor()).toBe("1")
    expect(await selectJobs()).toHaveLength(0)
    expect((await pool.query(`SELECT * FROM ${payloads}`)).rows).toHaveLength(0)
  })

  test("a lost commit response does not let a stale tick produce another job", async () => {
    const candidate = await seed()
    const lostReply: ApplicationAdapter = {
      ...adapter,
      ownedTransaction: (body) =>
        adapter
          .ownedTransaction(body)
          .pipe(
            Effect.andThen(
              Effect.fail(new PostgreSqlFailure({ commitKnowledge: "Unknown" }))
            )
          )
    }
    await expect(Effect.runPromise(tick(lostReply)(candidate))).rejects.toMatchObject({
      commitKnowledge: "Unknown"
    })
    expect(await cursor()).not.toBe("1")
    await expect(Effect.runPromise(tick()(candidate))).resolves.toBeUndefined()
    expect(await selectJobs()).toHaveLength(1)
  })

  test("matching registration keeps the cursor and first encoded template", async () => {
    const candidate = await seed()
    const result = await Effect.runPromise(tick()(candidate))
    const replacement = {
      ...prepared,
      encoded: {
        ...prepared.encoded,
        payloadBytes: new TextEncoder().encode('"changed bytes"')
      }
    }
    await expect(Effect.runPromise(register()(definition, replacement))).resolves.toEqual(
      {
        generation: candidate.generation
      }
    )
    expect(await cursor()).toBe(String(result?.nextTickAt))
    const { rows } = await pool.query(`SELECT payload FROM ${schedules}`)
    expect(new Uint8Array(rows[0]?.payload)).toEqual(prepared.encoded.payloadBytes)
    await expect(
      Effect.runPromise(
        register()({ ...definition, every: Duration.millis(500) }, prepared)
      )
    ).rejects.toMatchObject({ _tag: "RepeatableRegistrationConflict" })
  })

  test("due selection is bounded and a fresh scheduler uses the stored template", async () => {
    const before = await seed()
    await Effect.runPromise(
      register()(
        { ...definition, key: "later", firstTickAt: DateTime.makeUnsafe(2) },
        prepared
      )
    )
    await expect(Effect.runPromise(due()(1))).resolves.toEqual([before])
    await expect(Effect.runPromise(due()(0))).rejects.toMatchObject({
      reason: "invalid-input"
    })
    const result = await Effect.runPromise(tick(Adapter.make(App.source(pool)))(before))
    expect(await selectJobs()).toMatchObject([
      { id: result?.jobId, kind: prepared.catalog.name }
    ])
    const { rows } = await pool.query(`SELECT payload FROM ${payloads}`)
    expect(new Uint8Array(rows[0]?.payload)).toEqual(prepared.encoded.payloadBytes)
  })

  test("the public scheduler registers a typed producer and ticks without it", async () => {
    await migrate()
    const makeScheduler = Jobs.makeRepeatable({
      ...mapping,
      operationResponseBudget: Duration.millis(100)
    }).pipe(Effect.provideService(PostgreSqlApplication, adapter))

    await Effect.runPromise(
      Effect.gen(function* () {
        const queue = yield* Queue.make("reports")
        const job = yield* Job.make({ name: "reports.refresh", payload: Schema.String })
        const producer = yield* Producer.make("reports.refresh").pipe(
          Producer.withSlot("refresh", job, { queue })
        )
        const scheduler = yield* makeScheduler
        yield* scheduler.register(producer, definition, {
          slot: "refresh",
          payload: "daily"
        })
      })
    )

    const scheduler = await Effect.runPromise(makeScheduler)
    await expect(
      Effect.runPromise(scheduler.inspect({ key: "missing", limit: 1 }))
    ).resolves.toBeUndefined()
    await expect(
      Effect.runPromise(scheduler.inspect({ key: definition.key, limit: 0 }))
    ).rejects.toMatchObject({ reason: "invalid-input" })
    expect(
      await Effect.runPromise(scheduler.inspect({ key: definition.key, limit: 1 }))
    ).toEqual({
      ...definition,
      nextTickAt: definition.firstTickAt,
      occurrences: []
    })
    const outcomes = await Effect.runPromise(scheduler.tick({ limit: 1 }))
    expect(outcomes).toMatchObject([
      { key: definition.key, outcome: { _tag: "Success" } }
    ])
    expect(await selectJobs()).toMatchObject([
      { queue: "reports", kind: "reports.refresh" }
    ])
    const outcome = outcomes[0]?.outcome
    if (outcome?._tag !== "Success" || outcome.success === undefined) {
      throw new Error("Expected a committed occurrence")
    }
    const materialized = outcome.success
    expect(
      await Effect.runPromise(scheduler.inspect({ key: definition.key, limit: 1 }))
    ).toEqual({
      ...definition,
      nextTickAt: materialized.nextTickAt,
      occurrences: [
        {
          jobId: materialized.jobId,
          scheduleKey: definition.key,
          scheduledFor: materialized.scheduledFor,
          state: "Pending"
        }
      ]
    })
  })

  test("inspection returns a capped newest-first list and validates whole-millisecond time", async () => {
    await migrate()
    const scheduler = await Effect.runPromise(
      Jobs.makeRepeatable({
        ...mapping,
        operationResponseBudget: Duration.millis(100)
      }).pipe(Effect.provideService(PostgreSqlApplication, adapter))
    )
    for (const every of [Duration.zero, Duration.nanos(1_500_000n), Duration.infinity]) {
      await expect(
        Effect.runPromise(register()({ ...definition, every }, prepared))
      ).rejects.toMatchObject({ reason: "invalid-input" })
    }
    await expect(
      Effect.runPromise(
        register()({ ...definition, firstTickAt: DateTime.makeUnsafe(0) }, prepared)
      )
    ).rejects.toMatchObject({ reason: "invalid-input" })
    await Effect.runPromise(
      register()({ ...definition, every: Duration.millis(1) }, prepared)
    )
    await Effect.runPromise(scheduler.tick({ limit: 1 }))
    await pool.query("SELECT pg_sleep(0.01)")
    await Effect.runPromise(scheduler.tick({ limit: 1 }))
    const history = await Effect.runPromise(
      scheduler.inspect({ key: definition.key, limit: 10 })
    )
    const [newest, oldest] = history?.occurrences ?? []
    if (newest === undefined || oldest === undefined) {
      throw new Error("Expected two retained occurrences")
    }
    expect(DateTime.toEpochMillis(newest.scheduledFor)).toBeGreaterThan(
      DateTime.toEpochMillis(oldest.scheduledFor)
    )
    expect(newest.jobId).not.toBe(oldest.jobId)
    expect(
      await Effect.runPromise(scheduler.inspect({ key: definition.key, limit: 1 }))
    ).toEqual({
      ...history,
      occurrences: [newest]
    })
  })

  test("the optional migration preserves existing jobs and ordinary producer deduplication", async () => {
    const service = await makeJobs()
    await Effect.runPromise(service.ready)
    const producer = await Effect.runPromise(
      Effect.gen(function* () {
        const queue = yield* Queue.make("existing")
        const job = yield* Job.make({ name: "existing.job", payload: Schema.String })
        return yield* Producer.make("existing.job").pipe(
          Producer.withSlot("job", job, { queue })
        )
      })
    )
    const enqueue = service.withTransaction(() =>
      producer.enqueue({
        slot: "job",
        operationId: "existing-request",
        payload: "keep me"
      })
    )
    const original = await Effect.runPromise(enqueue)
    const before = await selectJobs()
    const artifactsBefore = (await pool.query(`SELECT * FROM ${payloads}`)).rows

    const candidate = await seed()
    await Effect.runPromise(service.ready)
    await expect(Effect.runPromise(enqueue)).resolves.toMatchObject({
      _tag: "AlreadyPresent",
      jobId: original.jobId
    })
    expect(await selectJobs()).toEqual(before)
    expect((await pool.query(`SELECT * FROM ${payloads}`)).rows).toEqual(artifactsBefore)
    await expect(Effect.runPromise(tick()(candidate))).resolves.toBeDefined()
    expect(await selectJobs()).toHaveLength(2)
  })

  test("a persisted incompatible policy cannot monopolize ticks with limit one", async () => {
    await migrate()
    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const queue = yield* Queue.make("rotation")
        const job = yield* Job.make({ name: "rotation.work", payload: Schema.String })
        const producer = yield* Producer.make("rotation.work").pipe(
          Producer.withSlot("work", job, { queue })
        )
        const policy = yield* Policy.make({
          leaseDuration: Duration.millis(101),
          attemptTimeout: Duration.millis(100)
        })
        const current = yield* Jobs.makeRepeatable({
          ...mapping,
          operationResponseBudget: Duration.millis(100)
        })
        const previous = yield* Jobs.makeRepeatable({
          ...mapping,
          operationResponseBudget: Duration.millis(1)
        })
        const blocked = {
          key: "blocked",
          firstTickAt: DateTime.makeUnsafe(1),
          every: Duration.millis(100_000_000_000_000)
        }
        const healthy = {
          ...blocked,
          key: "healthy",
          firstTickAt: DateTime.makeUnsafe(2)
        }
        const blockedInput = { slot: "work", payload: "blocked", policy } as const
        const rejected = yield* current
          .register(producer, blocked, blockedInput)
          .pipe(Effect.result)
        const registered = yield* previous.register(producer, blocked, blockedInput)
        const good = yield* current.register(producer, healthy, {
          slot: "work",
          payload: "healthy"
        })
        const first = yield* current.tick({ limit: 1 })
        // A newly constructed scheduler must continue the same rotation.
        const restarted = yield* Jobs.makeRepeatable({
          ...mapping,
          operationResponseBudget: Duration.millis(100)
        })
        const second = yield* restarted.tick({ limit: 1 })
        const third = yield* restarted.tick({ limit: 1 })
        return { rejected, registered, good, first, second, third }
      }).pipe(Effect.provideService(PostgreSqlApplication, adapter))
    )
    const incompatible = { _tag: "Failure", failure: { _tag: "JobPolicyIncompatible" } }
    expect(outcome.rejected).toMatchObject(incompatible)
    expect(outcome.first).toMatchObject([{ key: "blocked", outcome: incompatible }])
    expect(outcome.second).toMatchObject([
      { key: "healthy", outcome: { _tag: "Success" } }
    ])
    expect(outcome.third).toMatchObject([{ key: "blocked", outcome: incompatible }])
    expect(await selectJobs()).toMatchObject([
      { operation_id: `repeatable/${outcome.good.generation}/2` }
    ])
    const { rows } = await pool.query(`SELECT payload FROM ${payloads}`)
    expect(rows).toHaveLength(1)
    expect(new TextDecoder().decode(rows[0]?.payload)).toBe('"healthy"')
    const state = await pool.query(
      `SELECT schedule_key, generation::text, next_tick_at::text FROM ${schedules} ORDER BY schedule_key`
    )
    expect(state.rows).toEqual([
      {
        schedule_key: "blocked",
        generation: outcome.registered.generation,
        next_tick_at: "1"
      },
      {
        schedule_key: "healthy",
        generation: outcome.good.generation,
        next_tick_at: "100000000000002"
      }
    ])
  })

  test("a restarted scheduler survives job cleanup without replaying an old occurrence", async () => {
    const policy = await Effect.runPromise(
      Policy.make({ completedRetention: Duration.millis(1) })
    )
    const candidate = await seed({ ...prepared, policy })
    const result = await Effect.runPromise(tick()(candidate))
    if (result === undefined) {
      throw new Error("Expected the repeatable occurrence to be enqueued")
    }
    const service = await makeJobs()
    const claimed = await Effect.runPromise(
      service.store.claim({
        queue: prepared.catalog.queue,
        supportedCatalog: [prepared.catalog],
        leaseToken: Schema.decodeSync(Lifecycle.LeaseToken)(randomUUID())
      })
    )
    expect(claimed._tag).toBe("Claimed")
    if (claimed._tag !== "Claimed") {
      throw new Error("Expected the repeatable occurrence to be claimed")
    }
    expect(claimed.claim.snapshot.jobId).toBe(result.jobId)
    await expect(
      Effect.runPromise(
        service.store.finalize({
          ownership: claimed.claim.ownership,
          before: claimed.claim.snapshot,
          finalization: Lifecycle.JobFinalizations.Complete()
        })
      )
    ).resolves.toMatchObject({ _tag: "Applied" })
    await pool.query("SELECT pg_sleep(0.01)")
    await expect(Effect.runPromise(service.cleanup.cleanup(1))).resolves.toBe(1)
    expect(await selectJobs()).toHaveLength(0)
    expect((await pool.query(`SELECT * FROM ${payloads}`)).rows).toHaveLength(0)
    expect((await pool.query(`SELECT * FROM ${occurrences}`)).rows).toHaveLength(0)

    await pool.end()
    pool = openPool()
    adapter = Adapter.make(App.source(pool))
    expect(await cursor()).toBe(String(result.nextTickAt))
    await expect(Effect.runPromise(tick()(candidate))).resolves.toBeUndefined()
    expect(await selectJobs()).toHaveLength(0)
  })
})
