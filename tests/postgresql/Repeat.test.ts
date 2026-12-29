import { readFileSync } from "node:fs"
import { join } from "node:path"
import { DateTime, Deferred, Duration, Effect, Schema } from "effect"
import { TestClock } from "effect/testing"
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest"
import * as Producer from "../../src/JobProducer.js"
import * as Queue from "../../src/JobQueue.js"
import * as Repeat from "../../src/JobRepeat.js"
import * as Jobs from "../../src/postgresql/PostgreSqlJobs.js"
import * as Tables from "../../src/postgresql/PostgreSqlSchema.js"
import { PostgreSqlApplication } from "../../src/postgresql/PostgreSqlTransaction.js"
import { EncryptedDocument, keys, keysLayer } from "../core/codec/EncryptedFixture.js"
import * as App from "../qualification/d6-pg/ApplicationTransactions.js"
import { Pool } from "../qualification/d6-pg/PgDriver.js"
import { readQualificationResource } from "../qualification/Resource.js"
import * as Adapter from "./Adapter.js"

const directory = process.env.D6_RESOURCE_DIRECTORY

const mapping = Tables.tables({
  schema: "repeat_fixture",
  jobsTable: "tasks",
  payloadsTable: "artifacts"
})

const options = { ...mapping, operationResponseBudget: Duration.millis(100) }
const { jobs, payloads } = Tables.relations(mapping)
const repeats = `"${mapping.schema}"."${Tables.repeatableTableName(mapping)}"`
const queue = Effect.runSync(Queue.make("billing"))

const producer = Effect.runSync(
  Producer.make("invoice").pipe(
    Producer.withSlot("issue", { name: "billing.issue", version: 1, payload: Schema.String }, { queue })
  )
)

const id = { key: "monthly", revision: 1 }
const template = { slot: "issue", payload: "v1" } as const
const period = Duration.days(7)
const run = Effect.runPromise

describe.skipIf(!directory)("repeatable jobs on PostgreSQL", () => {
  let pool: Pool
  let scheduler: Repeat.Service
  let firstAt: DateTime.Utc

  const make = (fault?: () => App.CommitFault) =>
    run(
      Jobs.makeRepeatable(options).pipe(
        Effect.provideService(PostgreSqlApplication, Adapter.make(App.source(pool), fault))
      )
    )

  const register = (key = id.key, revision = 1, payload = "v1") =>
    run(scheduler.register(producer, { key, revision, firstAt, every: period }, { ...template, payload }))

  const tick = (service = scheduler) => run(service.tick({ limit: 1 }))

  const count = async () =>
    (await pool.query(`SELECT id,operation_id,initial_available_at FROM ${jobs}`)).rows

  beforeAll(async () => {
    const ownership = readQualificationResource(directory!)

    const env = Object.fromEntries(
      readFileSync(join(directory!, "postgres.env"), "utf8")
        .trim()
        .split("\n")
        .map((line) => line.split("="))
    )

    pool = new Pool({
      host: "127.0.0.1",
      port: Number(ownership.ports["5432/tcp"][0].HostPort),
      user: env.POSTGRES_USER,
      password: env.POSTGRES_PASSWORD,
      database: env.POSTGRES_DB,
      connectionTimeoutMillis: 2000,
      statement_timeout: 5000,
      max: 6
    })

    await pool.query(`CREATE SCHEMA "${mapping.schema}"`)
    await pool.query(Tables.migration(mapping))

    const ordinary = await run(
      Jobs.make(options).pipe(Effect.provideService(PostgreSqlApplication, Adapter.make(App.source(pool))))
    )

    await run(
      ordinary.withTransaction(() => producer.enqueue({ ...template, operationId: "before-migration" }))
    )

    await pool.query(Tables.repeatableMigration(mapping))
    expect(await count()).toHaveLength(1)
    scheduler = await make()
  })

  beforeEach(async () => {
    await pool.query(`TRUNCATE ${jobs},${payloads},${repeats}`)
    firstAt = DateTime.makeUnsafe(DateTime.toEpochMillis((await run(scheduler.observe)).observedAt) - 60_000)
  })

  afterAll(async () => {
    await pool?.query(`DROP SCHEMA IF EXISTS "${mapping.schema}" CASCADE`)
    await pool?.end()
  })

  test("concurrent registration and ticks, restart, retention and ordinary claim", async () => {
    await Promise.all([register(), register(), register()])
    const outcomes = (await Promise.all([tick(), tick(), tick(await make())])).flat()
    expect(outcomes.filter((item) => item._tag === "Enqueued")).toHaveLength(1)
    const at = DateTime.toEpochMillis(firstAt)

    expect(await count()).toMatchObject([
      { operation_id: `repeat:monthly:1:${at}`, initial_available_at: String(at) }
    ])

    const ordinary = await run(
      Jobs.make(options).pipe(Effect.provideService(PostgreSqlApplication, Adapter.make(App.source(pool))))
    )

    const claimed = await run(
      ordinary.store.claim({
        queue: queue.name,
        supportedCatalog: [{ queue: queue.name, name: "billing.issue", version: 1 }],
        leaseToken: crypto.randomUUID()
      })
    )

    expect(claimed._tag).toBe("Claimed")

    if (claimed._tag === "Claimed") {
      const request = await run(
        Effect.fromResult(
          Schema.decodeUnknownResult(
            Schema.Struct({ producer: Schema.Struct({ operationId: Schema.String }) })
          )(claimed.claim.prepared)
        )
      )

      expect(Repeat.occurrence(request.producer.operationId)).toEqual({
        ...id,
        scheduledFor: firstAt
      })
    }

    await pool.query(`DELETE FROM ${jobs}`)
    const status = await register()
    expect(DateTime.toEpochMillis(status.nextAt!)).toBe(at + Duration.toMillis(period))
    expect(await tick(await make())).toEqual([])
  })

  test("registration compares protected projections; publication reuses the first ciphertext without encoding services", async () => {
    const encrypted = Effect.runSync(
      Producer.make("sealed").pipe(
        Producer.withSlot(
          "deliver",
          { name: "invoice.sealed", version: 1, payload: EncryptedDocument },
          { queue }
        )
      )
    )

    const submit = (active: string, total = 42n) =>
      run(
        scheduler
          .register(
            encrypted,
            { ...id, every: period, firstAt },
            {
              slot: "deliver",
              payload: { recipient: "private-marker", total }
            }
          )
          .pipe(Effect.provide(keysLayer(keys(active))))
      )

    const stored = async () => (await pool.query(`SELECT definition FROM ${repeats}`)).rows[0]!.definition
    await submit("one")
    const initial = await stored()
    await submit("two")
    expect(await stored()).toEqual(initial)

    await expect(submit("two", 43n)).rejects.toMatchObject({
      reason: "revision-conflict"
    })

    expect(await tick(await make())).toMatchObject([{ _tag: "Enqueued" }])

    const published = (await pool.query(`SELECT convert_from(payload,'UTF8') AS body FROM ${payloads}`))
      .rows[0]!

    expect(published.body).toContain('"keyId":"one"')
    expect(published.body).not.toContain("private-marker")
  })

  test("revision changes preserve cadence and stale deploys cannot revive a cancellation", async () => {
    await register()

    await expect(register(id.key, 1, "different")).rejects.toMatchObject({
      reason: "revision-conflict"
    })

    await tick()
    const prior = await run(scheduler.inspect(id.key))
    expect((await register(id.key, 2, "new")).nextAt).toEqual(prior?.nextAt)

    await expect(run(scheduler.cancel(prior!))).rejects.toMatchObject({
      reason: "revision-conflict"
    })

    const current = await run(scheduler.inspect(id.key))
    expect((await run(scheduler.cancel(current!))).state).toBe("Cancelled")

    await expect(register(id.key, 2, "new")).rejects.toMatchObject({
      reason: "revision-conflict"
    })

    await expect(register()).rejects.toMatchObject({ reason: "revision-conflict" })
    expect((await run(scheduler.observe)).nextAt).toBeNull()
    expect((await register(id.key, 3)).state).toBe("Active")
  })

  test("the idle recheck sees earlier registrations, replacement and cancellation during sleep", async () => {
    await run(
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.toEpochMillis(firstAt))
        const idle = yield* Deferred.make<void>()
        const published = yield* Deferred.make<ReadonlyArray<Repeat.Outcome>>()

        yield* Repeat.run({ limit: 3, idlePoll: Duration.seconds(5) }).pipe(
          Effect.provideService(Repeat.JobRepeat, {
            ...scheduler,
            observe: scheduler.observe.pipe(Effect.tap(() => Deferred.succeed(idle, undefined))),
            tick: (input) =>
              scheduler
                .tick(input)
                .pipe(
                  Effect.tap((page) => (page.length > 0 ? Deferred.succeed(published, page) : Effect.void))
                )
          }),
          Effect.forkScoped
        )

        yield* Deferred.await(idle)
        yield* TestClock.adjust(1)
        yield* scheduler.register(producer, { ...id, firstAt, every: period }, template)
        yield* scheduler.cancel(id)

        for (const revision of [1, 2]) {
          yield* scheduler.register(producer, { key: "early", revision, firstAt, every: period }, template)
        }

        yield* TestClock.adjust(4998)
        expect(yield* Deferred.isDone(published)).toBe(false)
        yield* TestClock.adjust(1)

        expect(yield* Deferred.await(published)).toMatchObject([
          { _tag: "Enqueued", key: "early", revision: 2 }
        ])
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer()), Effect.timeout("5 seconds"))
    )

    expect(await count()).toHaveLength(1)
  })

  test.each(["after-durable", "before-send"] as const)(
    "the original publisher reselects alongside a second publisher after Unknown: %s",
    async (fault) => {
      await register()
      let transactions = 0
      const faulty = await make(() => (++transactions === 2 ? fault : undefined))
      const at = DateTime.toEpochMillis(firstAt)
      const next = at + Duration.toMillis(period)
      const committed = fault === "after-durable"

      await run(
        Effect.gen(function* () {
          const lost = yield* Deferred.make<ReadonlyArray<Repeat.Outcome>>()
          const retrying = yield* Deferred.make<void>()
          const competing = yield* Deferred.make<void>()
          const retried = yield* Deferred.make<ReadonlyArray<Repeat.Outcome>>()
          const fresh = yield* Deferred.make<ReadonlyArray<Repeat.Outcome>>()

          const start = (service: Repeat.Service, original: boolean) =>
            Repeat.run({ limit: 1, retryInterval: Duration.millis(100) }).pipe(
              Effect.provideService(Repeat.JobRepeat, {
                ...service,
                tick: (input) =>
                  Effect.gen(function* () {
                    if (original && !(yield* Deferred.isDone(lost))) {
                      const page = yield* service.tick(input)
                      yield* Deferred.succeed(lost, page)

                      return page
                    }

                    // Rendezvous before either real selection. Freeze each result
                    // before observation can start another transaction.
                    yield* Deferred.succeed(original ? retrying : competing, undefined)
                    yield* Deferred.await(original ? competing : retrying)
                    const page = yield* service.tick(input)
                    yield* Deferred.succeed(original ? retried : fresh, page)

                    return yield* Effect.never
                  })
              }),
              Effect.forkScoped
            )

          yield* start(faulty, true)

          expect(yield* Deferred.await(lost)).toMatchObject([
            { _tag: "Failed", error: { commitKnowledge: "Unknown" } }
          ])

          expect(transactions).toBe(2)
          expect(yield* Effect.promise(count)).toHaveLength(committed ? 1 : 0)
          const prior = yield* scheduler.inspect(id.key)
          expect(DateTime.toEpochMillis(prior!.nextAt!)).toBe(committed ? next : at)
          yield* start(scheduler, false)
          const retry = yield* Deferred.await(retried)
          const other = yield* Deferred.await(fresh)
          // One new selection by the original publisher, plus any publication.
          expect(transactions).toBe(3 + retry.length)
          const outcomes = [...retry, ...other]
          expect(outcomes.filter((item) => item._tag === "Enqueued")).toHaveLength(committed ? 0 : 1)
          expect(outcomes.every((item) => item._tag === "Enqueued" || item._tag === "Skipped")).toBe(true)

          if (committed) {
            expect(outcomes).toEqual([])
          }
        }).pipe(Effect.scoped, Effect.timeout("5 seconds"))
      )

      expect(await count()).toMatchObject([{ operation_id: `repeat:monthly:1:${at}` }])
      const status = await run(scheduler.inspect(id.key))
      expect(DateTime.toEpochMillis(status!.nextAt!)).toBe(next)
      expect(await tick()).toEqual([])
    }
  )

  test("adding the sweep index preserves existing cursors and skips locked candidates", async () => {
    await register("a")
    await register("b")
    const before = (await pool.query(`SELECT * FROM ${repeats} ORDER BY key`)).rows
    await pool.query(Tables.repeatableSweepIndex(mapping))
    const lock = await pool.connect()

    try {
      expect((await pool.query(`SELECT * FROM ${repeats} ORDER BY key`)).rows).toEqual(before)
      await lock.query("BEGIN")
      await lock.query(`SELECT key FROM ${repeats} WHERE key='a' FOR UPDATE`)
      expect(await tick()).toMatchObject([{ _tag: "Enqueued", key: "b" }])
    } finally {
      await lock.query("ROLLBACK")
      lock.release()
      await pool.query(`DROP INDEX "${mapping.schema}"."${Tables.repeatableTableName(mapping)}_sweep"`)
    }

    expect(await tick()).toMatchObject([{ _tag: "Enqueued", key: "a" }])
    expect(await count()).toHaveLength(2)
  })

  test("a failed cursor update rolls back the job and a fresh scheduler rotates past that key", async () => {
    await register("a")
    await register("b")

    await pool.query(
      `ALTER TABLE ${repeats} ADD CONSTRAINT block_a CHECK (key <> 'a' OR next_at = ${DateTime.toEpochMillis(firstAt)})`
    )

    try {
      expect(await tick()).toMatchObject([{ _tag: "Failed", key: "a" }])
      expect(await count()).toHaveLength(0)
      expect(await tick(await make())).toMatchObject([{ _tag: "Enqueued", key: "b" }])
    } finally {
      await pool.query(`ALTER TABLE ${repeats} DROP CONSTRAINT block_a`)
    }

    expect(await tick()).toMatchObject([{ _tag: "Enqueued", key: "a" }])
  })

  test.each(["after-durable", "before-send"] as const)("uncertain publication: %s", async (fault) => {
    await register()
    let calls = 0
    const faulty = await make(() => (++calls === 2 ? fault : undefined))
    expect(await tick(faulty)).toMatchObject([{ _tag: "Failed", error: { commitKnowledge: "Unknown" } }])
    expect(calls).toBe(2)
    expect(await count()).toHaveLength(fault === "after-durable" ? 1 : 0)
    await tick(await make())
    expect(await count()).toHaveLength(1)
  })

  test("a matching ordinary producer row cannot stand in for schedule settlement", async () => {
    await register()

    const ordinary = await run(
      Jobs.make(options).pipe(Effect.provideService(PostgreSqlApplication, Adapter.make(App.source(pool))))
    )

    await run(
      ordinary.withTransaction(() =>
        producer.enqueue({
          ...template,
          operationId: `repeat:monthly:1:${DateTime.toEpochMillis(firstAt)}`
        })
      )
    )

    expect(await tick()).toMatchObject([{ _tag: "Failed", error: { reason: "identity-conflict" } }])
    expect((await run(scheduler.inspect(id.key)))?.nextAt).toEqual(firstAt)
  })
})
