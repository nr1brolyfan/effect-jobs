import { randomUUID } from "node:crypto"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import {
  Context,
  DateTime,
  Deferred,
  Duration,
  Effect,
  Fiber,
  Option,
  Schema
} from "effect"
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test
} from "vitest"
import { define } from "../../src/FailureCode.js"
import * as Job from "../../src/Job.js"
import * as JobFlow from "../../src/JobFlow.js"
import { JobFailures } from "../../src/JobFailure.js"
import { JobId } from "../../src/JobId.js"
import * as Lifecycle from "../../src/JobLifecycle.js"
import { decodeJobPayload } from "../../src/JobPayloadCodec.js"
import { defaultPolicy } from "../../src/JobPolicy.js"
import * as Policy from "../../src/JobPolicy.js"
import * as Producer from "../../src/JobProducer.js"
import * as Queue from "../../src/JobQueue.js"
import * as Retry from "../../src/JobRetryPolicy.js"
import type { ClaimedJob } from "../../src/JobStore.js"
import { JobWorker } from "../../src/JobWorker.js"
import { makePlan, maximumChildren } from "../../src/internal/flow/Plan.js"
import { bindResults, encodeResult, makeReader } from "../../src/internal/flow/Results.js"
import { drainWithOptions } from "../../src/internal/worker/Drain.js"
import { makeWithHandlers } from "../../src/internal/worker/Runtime.js"
import * as Tables from "../../src/postgresql/PostgreSqlSchema.js"
import * as PostgreSqlFlow from "../../src/postgresql/PostgreSqlFlow.js"
import {
  PostgreSqlApplication,
  PostgreSqlInvalidHandle
} from "../../src/postgresql/PostgreSqlTransaction.js"
import { makeHistoryWriter } from "../../src/postgresql/internal/AttemptHistory.js"
import * as Flow from "../../src/postgresql/internal/Flow.js"
import * as FlowProducer from "../../src/postgresql/internal/FlowProducer.js"
import { readyFlow } from "../../src/postgresql/internal/FlowReadiness.js"
import * as FlowSchema from "../../src/postgresql/internal/FlowSchema.js"
import { makeOperators } from "../../src/postgresql/internal/Operators.js"
import { ready } from "../../src/postgresql/internal/Readiness.js"
import { makeCleanup, makeStore } from "../../src/postgresql/internal/Store.js"
import { readQualificationResource } from "../qualification/Resource.mjs"
import * as App from "../qualification/d6-pg/ApplicationTransactions.js"
import { Pool } from "../qualification/d6-pg/PgDriver.js"
import * as Adapter from "./Adapter.js"

const resource = process.env.D6_RESOURCE_DIRECTORY
const mapping = Tables.tables({
  schema: "flow_fixture",
  jobsTable: "tasks",
  payloadsTable: "artifacts"
})
const tables = FlowSchema.relations(mapping)
const history = `"${mapping.schema}"."${Tables.attemptHistoryTableName(mapping)}"`
const parentQueue = Effect.runSync(Queue.make("reports"))
const childQueue = Effect.runSync(Queue.make("page"))
const parent = Effect.runSync(Job.make({ name: "reports.build", payload: Schema.String }))
const child = Effect.runSync(Job.make({ name: "reports.render", payload: Schema.String }))
const producer = Effect.runSync(
  Producer.make("report.request").pipe(
    Producer.withSlot("build", parent, { queue: parentQueue })
  )
)
const codes = define({ rejected: "fixture_rejected" })
const ResultSchema = Schema.DateTimeUtcFromString
const resultValue = DateTime.makeUnsafe("2026-01-02T03:04:05.000Z")
const complete = Lifecycle.JobFinalizations.Complete()
const input = (
  claim: ClaimedJob,
  finalization: Lifecycle.JobFinalization = complete
) => ({
  ownership: claim.ownership,
  before: claim.snapshot,
  finalization
})

describe.skipIf(resource === undefined)(
  "isolated parent–child transactions on real PostgreSQL",
  () => {
    let pool: Pool
    let application: Adapter.FixtureAdapter
    let production: ReturnType<typeof FlowProducer.make>
    let flows: ReturnType<typeof Flow.make>
    let store: ReturnType<typeof makeStore>
    let fault: App.CommitFault

    beforeAll(() => {
      const config = readQualificationResource(resource!)
      const env = Object.fromEntries(
        readFileSync(join(resource!, "postgres.env"), "utf8")
          .trim()
          .split("\n")
          .map((line) => line.split("="))
      )
      pool = new Pool({
        host: "127.0.0.1",
        port: Number(config.ports["5432/tcp"][0].HostPort),
        user: env.POSTGRES_USER,
        password: env.POSTGRES_PASSWORD,
        database: env.POSTGRES_DB,
        connectionTimeoutMillis: 2000,
        statement_timeout: 5000,
        max: 4
      })
    })
    beforeEach(async () => {
      fault = undefined
      await pool.query(`CREATE SCHEMA "${mapping.schema}"`)
      await pool.query(Tables.migration(mapping))
      await pool.query(PostgreSqlFlow.migration(mapping))
      await pool.query(Tables.attemptHistoryMigration(mapping))
      const source = App.source(pool)
      application = Adapter.make(source)
      production = FlowProducer.make(application, mapping, 100)
      const flowAdapter = Adapter.make(source, () => {
        const current = fault
        fault = undefined
        return current
      })
      flows = Flow.make(flowAdapter, mapping, 100)
      store = makeStore(
        flowAdapter,
        tables.jobs,
        tables.payloads,
        100,
        makeHistoryWriter(history, { mode: "all", ttlMillis: 60_000 }),
        flows
      )
    })
    afterEach(async () => {
      await pool.query(`DROP SCHEMA IF EXISTS "${mapping.schema}" CASCADE`)
    })
    afterAll(async () => {
      await pool?.end()
    })

    const claim = (queue: string, name: string) =>
      Effect.runPromise(
        store.claim({
          queue,
          supportedCatalog: [{ queue, name, version: 1 }],
          leaseToken: randomUUID()
        })
      )
    const claimOne = async (queue: string, name: string) => {
      const result = await claim(queue, name)
      if (result._tag !== "Claimed") {
        throw new Error(`expected a claim, got ${result._tag}`)
      }
      return result.claim
    }
    const binding = (policy: "allSettled" | "allSucceeded") => ({
      name: parent.name,
      version: parent.version,
      join: policy
    })
    const request = (operationId: string) =>
      ({ slot: "build", operationId, payload: "report" }) as const
    const enqueueRoot = async (policy: "allSettled" | "allSucceeded") =>
      (
        await Effect.runPromise(
          production.withTransaction(binding(policy), (tx) =>
            producer.enqueueInTransaction(tx, request(randomUUID()))
          )
        )
      ).jobId
    const runtime = () => ({
      ...flows,
      finalizeResult: store.finalize,
      reconcileResult: store.reconcileFinalization
    })
    const start = async (
      policy: "allSettled" | "allSucceeded",
      count: number,
      withResult = false,
      childPolicy = defaultPolicy
    ) => {
      const id = await enqueueRoot(policy)
      const active = await claimOne(parentQueue.name, parent.name)
      const { builder, prepare } = makePlan({
        render: {
          job: child,
          queue: childQueue,
          policy: childPolicy,
          ...(withResult ? { result: ResultSchema } : {})
        }
      })
      const make = async () => {
        const plan = await Effect.runPromise(
          prepare(
            id,
            count === 0
              ? []
              : [
                  builder.group(
                    "render",
                    Array.from({ length: count }, (_, index) => ({
                      key: String(index),
                      payload: `page-${index}`
                    }))
                  )
                ]
          )
        )
        return await Effect.runPromise(flows.preparePublish(active.ownership, plan))
      }
      return { id, make }
    }
    const state = async (id: string) =>
      (
        await pool.query(
          `SELECT j.state,j.attempts_made::int AS attempts,j.lifecycle_version::int AS version,j.lease_token,j.last_failure_code,r.phase,
      ARRAY(SELECT outcome FROM ${tables.members} WHERE parent_job_id=j.id ORDER BY ordinal) AS outcomes
      FROM ${tables.jobs} j JOIN ${tables.roots} r ON r.parent_job_id=j.id WHERE j.id=$1`,
          [id]
        )
      ).rows[0]
    const counts = async () =>
      (
        await pool.query(`SELECT
    (SELECT count(*)::int FROM ${tables.jobs}) AS jobs,
    (SELECT count(*)::int FROM ${tables.payloads}) AS payloads,
    (SELECT count(*)::int FROM ${tables.members}) AS members`)
      ).rows[0]

    const makePublic = () =>
      Effect.runPromise(
        PostgreSqlFlow.make({
          ...mapping,
          operationResponseBudget: Duration.millis(250)
        }).pipe(Effect.provideService(PostgreSqlApplication, application))
      )

    test("public PostgreSQL API joins domain production and drains installed typed handlers only for flows", async () => {
      const pg = await makePublic()
      const definition = await Effect.runPromise(
        JobFlow.make({
          name: parent.name,
          payload: parent.payload,
          children: { render: { job: child, queue: childQueue, result: ResultSchema } }
        })
      )
      class ClockValue extends Context.Service<ClockValue, DateTime.Utc>()(
        "tests/flows/ClockValue"
      ) {}
      const seen: Array<string> = []
      const handlers = await Effect.runPromise(
        JobFlow.handlers(definition, parentQueue, {
          fanOut: (parent, plan) =>
            Effect.succeed([
              plan.group("render", [{ key: "a", payload: parent.payload }])
            ]),
          children: {
            render: (child) =>
              Effect.gen(function* () {
                seen.push(child.payload)
                return yield* ClockValue
              })
          },
          collect: (_input, results) =>
            Effect.gen(function* () {
              const [render] = (yield* results.page({ child: "render" })).entries
              expect(render).toMatchObject({ _tag: "Completed", result: resultValue })
              seen.push("collect")
            })
        }).pipe(Effect.provideService(ClockValue, resultValue))
      )
      const worker = await Effect.runPromise(
        pg.worker(handlers, {
          queues: [{ queue: parentQueue }, { queue: childQueue, concurrency: 4 }]
        })
      )
      const ordinary = await Effect.runPromise(
        production.withTransaction(undefined, (tx) =>
          producer.enqueueInTransaction(tx, request("same-catalog-ordinary"))
        )
      )
      const enqueued = {
        operation: "report.public",
        operationId: "flow-1",
        queue: parentQueue,
        payload: "rendered"
      }
      const flow = await Effect.runPromise(
        application.applicationTransaction((handle) =>
          pg.joinTransaction(handle, definition, (enqueue) => enqueue(enqueued))
        )
      )
      expect(
        await Effect.runPromise(
          pg.withTransaction(definition, (enqueue) => enqueue(enqueued))
        )
      ).toEqual({ _tag: "AlreadyPresent", jobId: flow.jobId })
      for (const queue of [parentQueue, childQueue, parentQueue]) {
        expect(
          await Effect.runPromise(worker.drain(queue, { maxJobs: 1 }))
        ).toMatchObject({ claimed: 1 })
      }
      expect(seen).toEqual(["rendered", "collect"])
      expect(await state(flow.jobId)).toMatchObject({
        state: "Completed",
        outcomes: ["Completed"]
      })
      expect(
        (
          await pool.query(`SELECT state FROM ${tables.jobs} WHERE id=$1`, [
            ordinary.jobId
          ])
        ).rows
      ).toEqual([{ state: "Pending" }])
    })

    test("a recreated PostgreSQL flow worker respects a child's persisted retry lower bound", async () => {
      const pg = await makePublic()
      const policy = await Effect.runPromise(
        Policy.make({ retry: Retry.fixed(Duration.millis(1)) })
      )
      const definition = await Effect.runPromise(
        JobFlow.make({
          name: parent.name,
          payload: parent.payload,
          join: "allSettled",
          children: { render: { job: child, queue: childQueue, policy } }
        })
      )
      const calls: Array<string> = []
      const reports: Array<unknown> = []
      let floor = 0
      const makeWorker = (adapter: typeof pg) =>
        Effect.runPromise(
          Effect.gen(function* () {
            const handlers = yield* JobFlow.handlers(definition, parentQueue, {
              fanOut: (_input, plan) =>
                Effect.succeed([
                  plan.group(
                    "render",
                    ["ok", "limited", "rejected"].map((key) => ({
                      key,
                      payload: key
                    }))
                  )
                ]),
              children: {
                render: (input) =>
                  Effect.gen(function* () {
                    const attempt = input.context.nextFinalizationNumber
                    calls.push(`${input.payload}:${attempt}`)
                    if (input.payload === "rejected") {
                      return yield* Effect.fail(
                        JobFailures.Dead({ code: codes.rejected })
                      )
                    }
                    if (input.payload === "limited" && attempt === 1) {
                      const now = yield* Effect.promise(async () => {
                        const result = await pool.query<{ millis: number }>(
                          "SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::float8 AS millis"
                        )
                        return result.rows[0]!.millis
                      })
                      floor = now + 3000
                      return yield* Effect.fail(
                        JobFailures.Retry({
                          code: codes.rejected,
                          retryNotBefore: DateTime.makeUnsafe(floor)
                        })
                      )
                    }
                  })
              },
              collect: (_input, results) =>
                Effect.gen(function* () {
                  const { entries } = yield* results.page({ child: "render" })
                  reports.push(entries.map((entry) => [entry.key, entry._tag]))
                })
            })
            return yield* adapter.worker(handlers, {
              queues: [{ queue: parentQueue }, { queue: childQueue }]
            })
          })
        )
      const root = await Effect.runPromise(
        pg.withTransaction(definition, (enqueue) =>
          enqueue({
            operation: "report.public",
            operationId: "retry-lower-bound",
            queue: parentQueue,
            payload: "report"
          })
        )
      )
      const progress = () => Effect.runPromise(pg.inspect(definition, root.jobId))
      for (const raw of ["\0", `${root.jobId}\0extra`]) {
        const id = Schema.decodeSync(JobId)(raw)
        expect(await Effect.runPromise(pg.inspect(definition, id))).toEqual(Option.none())
      }
      expect(Option.getOrThrow(await progress())).toMatchObject({
        phase: "FanOut",
        state: "Pending",
        total: 0,
        settled: 0,
        children: []
      })
      const otherVersion = await Effect.runPromise(
        JobFlow.make({
          name: parent.name,
          version: 2,
          payload: parent.payload,
          children: { render: { job: child, queue: childQueue } }
        })
      )
      expect(
        Option.isNone(await Effect.runPromise(pg.inspect(otherVersion, root.jobId)))
      ).toBe(true)
      const first = await makeWorker(pg)
      expect(
        await Effect.runPromise(first.drain(parentQueue, { maxJobs: 1 }))
      ).toMatchObject({ claimed: 1 })
      expect(
        await Effect.runPromise(first.drain(childQueue, { maxJobs: 3 }))
      ).toMatchObject({ claimed: 3 })
      expect(floor).toBeGreaterThan(0)
      const readLimited = () =>
        pool.query(
          `SELECT j.state,j.available_at::float8 AS due,j.lease_token,j.attempts_made::int AS attempts
         FROM ${tables.jobs} j JOIN ${tables.members} m ON m.child_job_id=j.id
         WHERE m.parent_job_id=$1 AND m.child_key='limited'`,
          [root.jobId]
        )
      expect((await readLimited()).rows).toEqual([
        { state: "RetryScheduled", due: floor, lease_token: null, attempts: 1 }
      ])
      expect(await state(root.jobId)).toMatchObject({
        state: "WaitingChildren",
        outcomes: ["Completed", null, "Dead"]
      })
      const beforeInspection = await state(root.jobId)
      expect(Option.getOrThrow(await progress())).toMatchObject({
        phase: "WaitingChildren",
        state: "WaitingChildren",
        total: 3,
        settled: 2,
        children: [
          {
            alias: "render",
            key: "ok",
            state: "Completed",
            finalizedAttempts: 1,
            retryAt: null,
            failureCode: null
          },
          {
            alias: "render",
            key: "limited",
            state: "RetryScheduled",
            finalizedAttempts: 1,
            retryAt: floor,
            failureCode: codes.rejected
          },
          {
            alias: "render",
            key: "rejected",
            state: "Dead",
            finalizedAttempts: 1,
            retryAt: null,
            failureCode: codes.rejected
          }
        ]
      })
      expect(await state(root.jobId)).toEqual(beforeInspection)

      const resumed = await makeWorker(await makePublic())
      expect(
        await Effect.runPromise(resumed.drain(childQueue, { maxJobs: 1 }))
      ).toMatchObject({ _tag: "Idle", claimed: 0 })
      expect(
        await Effect.runPromise(resumed.drain(parentQueue, { maxJobs: 1 }))
      ).toMatchObject({ _tag: "Idle", claimed: 0 })
      expect(reports).toEqual([])
      // Wait until the actual database clock makes the original row due;
      // neither the test nor the new worker rewrites its saved availability.
      await pool.query(
        "SELECT pg_sleep(GREATEST(0, ($1::float8 - floor(extract(epoch FROM clock_timestamp()) * 1000)) / 1000.0))",
        [floor]
      )
      expect(
        await Effect.runPromise(resumed.drain(childQueue, { maxJobs: 1 }))
      ).toMatchObject({ claimed: 1 })
      expect(
        await Effect.runPromise(resumed.drain(parentQueue, { maxJobs: 1 }))
      ).toMatchObject({ claimed: 1 })
      expect([...calls].sort()).toEqual(["limited:1", "limited:2", "ok:1", "rejected:1"])
      expect(reports).toEqual([
        [
          ["ok", "Completed"],
          ["limited", "Completed"],
          ["rejected", "Failed"]
        ]
      ])
      expect(await state(root.jobId)).toMatchObject({
        state: "Completed",
        outcomes: ["Completed", "Completed", "Dead"]
      })
      expect(Option.getOrThrow(await progress())).toMatchObject({
        phase: "Collect",
        state: "Completed",
        total: 3,
        settled: 3
      })
    }, 15_000)

    test("flow workers select their queues and enforce the configured child concurrency", async () => {
      const pg = await makePublic()
      await Effect.runPromise(
        Effect.gen(function* () {
          const entered = yield* Deferred.make<void>()
          const release = yield* Deferred.make<void>()
          let active = 0
          let peak = 0
          const definition = yield* JobFlow.make({
            name: parent.name,
            payload: parent.payload,
            children: { render: { job: child, queue: childQueue } }
          })
          const handlers = yield* JobFlow.handlers(definition, parentQueue, {
            fanOut: (_input, plan) =>
              Effect.succeed([
                plan.group(
                  "render",
                  ["a", "b", "c"].map((key) => ({ key, payload: key }))
                )
              ]),
            collect: () => Effect.void,
            children: {
              render: () =>
                Effect.gen(function* () {
                  active++
                  peak = Math.max(peak, active)
                  if (active >= 2) {
                    yield* Deferred.succeed(entered, undefined)
                  }
                  yield* Deferred.await(release)
                }).pipe(
                  Effect.ensuring(
                    Effect.sync(() => {
                      active--
                    })
                  )
                )
            }
          })
          const unrelated = yield* Queue.make("unrelated")
          for (const queues of [
            [],
            [{ queue: unrelated }],
            [{ queue: childQueue, concurrency: 0 }],
            [{ queue: childQueue }, { queue: childQueue }]
          ]) {
            expect(
              yield* pg.worker(handlers, { queues }).pipe(Effect.result)
            ).toMatchObject({
              _tag: "Failure",
              failure: { _tag: "JobWorkerConfigurationError", field: "queues" }
            })
          }
          const parents = yield* pg.worker(handlers, { queues: [{ queue: parentQueue }] })
          const children = yield* pg.worker(handlers, {
            queues: [{ queue: childQueue, concurrency: 2 }]
          })
          expect(yield* children.drain(parentQueue).pipe(Effect.result)).toMatchObject({
            _tag: "Failure",
            failure: { _tag: "JobWorkerConfigurationError", field: "queues" }
          })
          yield* pg.withTransaction(definition, (enqueue) =>
            enqueue({
              operation: "report.public",
              operationId: "queue-options",
              queue: parentQueue,
              payload: "report"
            })
          )
          expect(yield* parents.drain(parentQueue, { maxJobs: 1 })).toMatchObject({
            claimed: 1
          })
          const drain = yield* Effect.forkChild(
            children.drain(childQueue, { maxJobs: 3 })
          )
          yield* Deferred.await(entered).pipe(Effect.timeout("3 seconds"))
          yield* Deferred.succeed(release, undefined)
          expect(yield* Fiber.join(drain)).toMatchObject({ claimed: 3 })
          expect(peak).toBe(2)
          expect(yield* parents.drain(parentQueue, { maxJobs: 1 })).toMatchObject({
            claimed: 1
          })
        })
      )
    })

    test("a flow worker cannot claim another parent version's child on the shared queue", async () => {
      const pg = await makePublic()
      const calls: Array<number> = []
      const install = (version: number) =>
        Effect.runPromise(
          Effect.gen(function* () {
            const definition = yield* JobFlow.make({
              name: parent.name,
              version,
              payload: parent.payload,
              children: { render: { job: child, queue: childQueue } }
            })
            const handlers = yield* JobFlow.handlers(definition, parentQueue, {
              fanOut: (input, plan) =>
                Effect.succeed([
                  plan.group("render", [{ key: "a", payload: input.payload }])
                ]),
              children: {
                render: () =>
                  Effect.sync(() => {
                    calls.push(version)
                  })
              },
              collect: () => Effect.void
            })
            const worker = yield* pg.worker(handlers, {
              queues: [{ queue: parentQueue }, { queue: childQueue }]
            })
            return { definition, worker }
          })
        )
      const v1 = await install(1)
      const v2 = await install(2)
      const enqueued = await Effect.runPromise(
        pg.withTransaction(v2.definition, (enqueue) =>
          enqueue({
            operation: "report.public",
            operationId: "v2",
            queue: parentQueue,
            payload: "v2"
          })
        )
      )
      const drain = (
        installed: typeof v1,
        queue: typeof parentQueue | typeof childQueue
      ) => Effect.runPromise(installed.worker.drain(queue, { maxJobs: 1 }))
      expect(await drain(v2, parentQueue)).toMatchObject({ claimed: 1 })
      expect(await drain(v1, childQueue)).toMatchObject({ claimed: 0 })
      expect(calls).toEqual([])
      expect(await state(enqueued.jobId)).toMatchObject({
        phase: "WaitingChildren",
        outcomes: [null]
      })
      expect(await drain(v2, childQueue)).toMatchObject({ claimed: 1 })
      expect(await drain(v2, parentQueue)).toMatchObject({ claimed: 1 })
      expect(calls).toEqual([2])
      expect(await state(enqueued.jobId)).toMatchObject({
        state: "Completed",
        outcomes: ["Completed"]
      })
    })

    test("public cleanup respects both budgets and domain holds, then releases children under their own retention", async () => {
      const pg = await makePublic()
      const root = await start("allSettled", 2)
      const published = await root.make()
      await Effect.runPromise(published.write)
      for (let index = 0; index < 2; index++) {
        await Effect.runPromise(
          store.finalize(input(await claimOne(childQueue.name, child.name)))
        )
      }
      await Effect.runPromise(
        store.finalize(input(await claimOne(parentQueue.name, parent.name)))
      )
      await pool.query(
        `UPDATE ${tables.jobs} SET cleanup_at=2,completed_at=1 WHERE state='Completed'`
      )
      await pool.query(`UPDATE ${tables.roots} SET reconcile_until=0`)
      expect(
        await Effect.runPromise(pg.cleanupFlows({ roots: 1, memberships: 1 }))
      ).toEqual({ rootsDeleted: 0, membershipsDeleted: 0 })
      expect(await Effect.runPromise(pg.cleanup(10))).toBe(0)
      const hold = `"${mapping.schema}"."receipt_hold"`
      await pool.query(
        `CREATE TABLE ${hold} (id text PRIMARY KEY REFERENCES ${tables.jobs}(id) ON DELETE RESTRICT)`
      )
      await pool.query(`INSERT INTO ${hold} VALUES ($1)`, [root.id])
      await expect(
        Effect.runPromise(pg.cleanupFlows({ roots: 1, memberships: 2 }))
      ).rejects.toMatchObject({ commitKnowledge: "NotCommitted" })
      expect(await counts()).toEqual({ jobs: 3, payloads: 3, members: 2 })
      await pool.query(`DELETE FROM ${hold} WHERE id=$1`, [root.id])
      expect(
        await Effect.runPromise(pg.cleanupFlows({ roots: 1, memberships: 2 }))
      ).toEqual({ rootsDeleted: 1, membershipsDeleted: 2 })
      expect(await counts()).toEqual({ jobs: 2, payloads: 2, members: 0 })
      expect(await Effect.runPromise(pg.cleanup(1))).toBe(1)
      expect(await Effect.runPromise(pg.cleanup(1))).toBe(1)
      expect(await counts()).toEqual({ jobs: 0, payloads: 0, members: 0 })
    })

    test.each(["publication", "settlement"] as const)(
      "short parent retention cannot erase %s evidence before reconciliation",
      async (kind) => {
        const id = await enqueueRoot("allSettled")
        const active = await claimOne(parentQueue.name, parent.name)
        const plan = makePlan({
          render: {
            job: child,
            queue: childQueue,
            policy: defaultPolicy,
            result: ResultSchema
          }
        })
        const prepared = await Effect.runPromise(
          plan.prepare(
            id,
            kind === "publication"
              ? []
              : [plan.builder.group("render", [{ key: "a", payload: "page" }])]
          )
        )
        // Same isolated mapping, with a generously bounded protocol so this case does not race the host scheduler.
        const adapter = Adapter.make(App.source(pool), () => {
          const current = fault
          fault = undefined
          return current
        })
        const withFault = Flow.make(adapter, mapping, 2_000)
        const fixtureStore = makeStore(
          adapter,
          tables.jobs,
          tables.payloads,
          2_000,
          undefined,
          withFault
        )
        const publication = await Effect.runPromise(
          withFault.preparePublish(active.ownership, prepared)
        )
        fault = kind === "publication" ? "after-durable" : undefined
        expect((await Effect.runPromise(publication.write))._tag).toBe(
          kind === "publication" ? "Unknown" : "Applied"
        )
        let reconcile = publication.reconcile
        if (kind === "settlement") {
          // Expire only the older publication hold; the last child must install its own.
          await pool.query(
            `UPDATE ${tables.roots} SET reconcile_until=0 WHERE parent_job_id=$1`,
            [id]
          )
          const request = input(await claimOne(childQueue.name, child.name))
          const encoded = await Effect.runPromise(encodeResult(ResultSchema, resultValue))
          fault = "after-durable"
          expect(
            (await Effect.runPromise(fixtureStore.finalize(request, encoded)))._tag
          ).toBe("Unknown")
          reconcile = fixtureStore.reconcileFinalization(request, encoded)
        }
        await Effect.runPromise(
          store.finalize(input(await claimOne(parentQueue.name, parent.name)))
        )
        await pool.query(
          `UPDATE ${tables.jobs} SET cleanup_at=2,completed_at=1 WHERE id=$1`,
          [id]
        )
        const pg = await makePublic()
        const cleanup = pg.cleanupFlows({ roots: 1, memberships: 1 })
        expect(await Effect.runPromise(cleanup)).toEqual({
          rootsDeleted: 0,
          membershipsDeleted: 0
        })
        expect((await Effect.runPromise(reconcile))._tag).toBe("Applied")
        await pool.query(
          `UPDATE ${tables.roots} SET reconcile_until=0 WHERE parent_job_id=$1`,
          [id]
        )
        expect(await Effect.runPromise(cleanup)).toEqual({
          rootsDeleted: 1,
          membershipsDeleted: kind === "publication" ? 0 : 1
        })
        expect((await Effect.runPromise(reconcile))._tag).not.toBe("Applied")
      }
    )

    test("linked finalization reconciles the recorded command, not another command with the same snapshot", async () => {
      const { make } = await start("allSettled", 1, false, {
        ...defaultPolicy,
        maxFinalizedAttempts: 1
      })
      await Effect.runPromise((await make()).write)
      const active = await claimOne(childQueue.name, child.name)
      expect(active.snapshot.policy.maxFinalizedAttempts).toBe(1)
      const dead = input(
        active,
        Lifecycle.JobFinalizations.Dead({ code: codes.rejected })
      )
      const retry = input(
        active,
        Lifecycle.JobFinalizations.Retry({ code: codes.rejected })
      )
      const after = active.snapshot.updatedAt
      expect(
        Lifecycle.finalize(active.snapshot, active.ownership, retry.finalization, after)
      ).toEqual(
        Lifecycle.finalize(active.snapshot, active.ownership, dead.finalization, after)
      )
      fault = "after-durable"
      expect((await Effect.runPromise(store.finalize(dead)))._tag).toBe("Unknown")
      expect((await Effect.runPromise(store.reconcileFinalization(dead)))._tag).toBe(
        "Applied"
      )
      expect((await Effect.runPromise(store.reconcileFinalization(retry)))._tag).not.toBe(
        "Applied"
      )
    })

    test("collect paging distinguishes an empty page from recovery and cleanup before the page statement", async () => {
      const { id, make } = await start("allSettled", 1)
      await Effect.runPromise((await make()).write)
      await Effect.runPromise(
        store.finalize(input(await claimOne(childQueue.name, child.name)))
      )
      const collect = await claimOne(parentQueue.name, parent.name)
      expect(
        await Effect.runPromise(
          flows.readPage(collect.ownership, { child: "render", after: 0, limit: 1 })
        )
      ).toEqual({ rows: [], more: false })
      let interleaved = false
      const pg = await makePublic()
      const gated: typeof application = {
        ...application,
        ownedTransaction: (body) =>
          application.ownedTransaction((query) =>
            body({
              query: (text, params) =>
                text.includes("m.ordinal>$3")
                  ? Effect.promise(async () => {
                      interleaved = true
                      await pool.query(
                        `UPDATE ${tables.jobs} SET lease_expires_at=1 WHERE id=$1`,
                        [id]
                      )
                      expect(
                        await Effect.runPromise(store.recoverExpired(parentQueue.name, 1))
                      ).toBe(1)
                      await Effect.runPromise(
                        store.finalize(
                          input(await claimOne(parentQueue.name, parent.name))
                        )
                      )
                      await pool.query(
                        `UPDATE ${tables.jobs} SET cleanup_at=2,completed_at=1 WHERE id=$1`,
                        [id]
                      )
                      await pool.query(
                        `UPDATE ${tables.roots} SET reconcile_until=0 WHERE parent_job_id=$1`,
                        [id]
                      )
                      expect(
                        (
                          await Effect.runPromise(
                            pg.cleanupFlows({ roots: 1, memberships: 1 })
                          )
                        ).rootsDeleted
                      ).toBe(1)
                    }).pipe(Effect.andThen(query.query(text, params)))
                  : query.query(text, params)
            })
          )
      }
      await expect(
        Effect.runPromise(
          Flow.make(gated, mapping, 100).readPage(collect.ownership, {
            child: "render",
            after: -1,
            limit: 1
          })
        )
      ).rejects.toMatchObject({ reason: "unavailable" })
      expect(interleaved).toBe(true)
    })

    test("readiness accepts the exact flow layout and rejects missing storage and altered result columns", async () => {
      await Effect.runPromise(readyFlow(application, mapping))
      await expect(
        Effect.runPromise(ready(application, tables.jobs, tables.payloads))
      ).rejects.toMatchObject({
        readiness: { check: "operator-lineage-and-state" }
      })
      await pool.query(
        `ALTER TABLE ${tables.members} ALTER COLUMN result_required DROP NOT NULL`
      )
      await expect(
        Effect.runPromise(readyFlow(application, mapping))
      ).rejects.toMatchObject({ readiness: { check: "flow" } })
      await pool.query(`DROP TABLE ${tables.members}`)
      await expect(
        Effect.runPromise(readyFlow(application, mapping))
      ).rejects.toMatchObject({ readiness: { check: "flow" } })
    })

    test("maintenance refuses flow mutations before changing jobs and cleanup keeps roots and children pinned", async () => {
      const root = await enqueueRoot("allSettled")
      const adapter = {
        ...application,
        ambient: Effect.flatMap(App.activeHandle, (handle) =>
          Option.isSome(handle)
            ? application.validate(handle.value)
            : Effect.fail(new PostgreSqlInvalidHandle({ reason: "inactive-handle" }))
        )
      }
      const operators = makeOperators(adapter, tables.jobs, tables.payloads, 100, tables)
      const cancel = (jobId: typeof root) =>
        Effect.runPromise(
          application.applicationTransaction(() =>
            operators.cancel({ jobId, state: "Pending", lifecycleVersion: 0 })
          )
        )
      await expect(cancel(root)).rejects.toMatchObject({ reason: "not-eligible" })
      const active = await claimOne(parentQueue.name, parent.name)
      const { builder, prepare } = makePlan({
        render: { job: child, queue: childQueue, policy: defaultPolicy }
      })
      const command = await Effect.runPromise(
        prepare(root, [builder.group("render", [{ key: "a", payload: "page" }])]).pipe(
          Effect.flatMap((plan) => flows.preparePublish(active.ownership, plan))
        )
      )
      await Effect.runPromise(command.write)
      const claimed = await claimOne(childQueue.name, child.name)
      await expect(cancel(claimed.ownership.jobId)).rejects.toMatchObject({
        reason: "not-eligible"
      })
      await Effect.runPromise(store.finalize(input(claimed)))
      await Effect.runPromise(
        store.finalize(input(await claimOne(parentQueue.name, parent.name)))
      )
      const ordinary = await Effect.runPromise(
        production.withTransaction(undefined, (tx) =>
          producer.enqueueInTransaction(tx, request("ordinary"))
        )
      )
      await Effect.runPromise(
        store.finalize(input(await claimOne(parentQueue.name, parent.name)))
      )
      await pool.query(
        `UPDATE ${tables.jobs} SET cleanup_at=2,completed_at=1 WHERE state='Completed'`
      )
      expect(
        await Effect.runPromise(makeCleanup(application, tables.jobs, tables).cleanup(10))
      ).toBe(1)
      expect(
        (await pool.query(`SELECT id FROM ${tables.jobs} WHERE id=$1`, [ordinary.jobId]))
          .rows
      ).toEqual([])
      expect(await counts()).toEqual({ jobs: 2, payloads: 2, members: 1 })
    })

    test("commits the domain receipt, root job, and flow mode together; mode conflicts abort even if caught", async () => {
      const receipts = `"${mapping.schema}"."report_receipts"`
      await pool.query(`CREATE TABLE ${receipts} (id text PRIMARY KEY)`)
      const produce = (policy: ReturnType<typeof binding> | undefined, abort = false) =>
        Effect.runPromise(
          application.applicationTransaction((handle) =>
            Effect.gen(function* () {
              yield* handle.query(`INSERT INTO ${receipts} VALUES ($1)`, [randomUUID()])
              const created = yield* production.joinTransaction(handle, policy, (tx) =>
                producer.enqueueInTransaction(tx, request("same-operation"))
              )
              if (abort) {
                return yield* Effect.fail("rollback-fixture")
              }
              return created
            })
          )
        )
      const receiptCount = async () =>
        (await pool.query(`SELECT count(*)::int AS total FROM ${receipts}`)).rows[0]
          ?.total
      await expect(produce(binding("allSettled"), true)).rejects.toBe("rollback-fixture")
      expect(await receiptCount()).toBe(0)
      expect(await counts()).toEqual({ jobs: 0, payloads: 0, members: 0 })
      expect(
        (await pool.query(`SELECT parent_job_id FROM ${tables.roots}`)).rows
      ).toEqual([])

      const first = await produce(binding("allSettled"))
      expect(first._tag).toBe("Inserted")
      expect(await state(first.jobId)).toMatchObject({
        state: "Pending",
        phase: "FanOut"
      })
      expect(await produce(binding("allSettled"))).toEqual({
        _tag: "AlreadyPresent",
        jobId: first.jobId
      })
      for (const mode of [undefined, binding("allSucceeded")]) {
        await expect(
          Effect.runPromise(
            application.applicationTransaction((handle) =>
              Effect.gen(function* () {
                yield* handle.query(`INSERT INTO ${receipts} VALUES ($1)`, [randomUUID()])
                const conflict = yield* production
                  .joinTransaction(handle, mode, (tx) =>
                    producer.enqueueInTransaction(tx, request("same-operation"))
                  )
                  .pipe(Effect.result)
                expect(conflict).toMatchObject({
                  _tag: "Failure",
                  failure: { _tag: "JobIntegrityConflict" }
                })
              })
            )
          )
        ).rejects.toMatchObject({ commitKnowledge: "NotCommitted" })
      }
      expect(await receiptCount()).toBe(2)
      expect(await counts()).toEqual({ jobs: 1, payloads: 1, members: 0 })
    })

    test("worker resumes collect after a lost publication response and retries only collect", async () => {
      const id = await enqueueRoot("allSucceeded")
      const definition = await Effect.runPromise(
        JobFlow.make({
          name: parent.name,
          payload: parent.payload,
          join: "allSucceeded",
          children: { render: { job: child, queue: childQueue, result: ResultSchema } }
        })
      )
      const parentCatalog = { queue: parentQueue.name, name: parent.name, version: 1 }
      const childCatalog = { queue: childQueue.name, name: child.name, version: 1 }
      const seen: Array<string> = []
      const reconciliation: Array<string> = []
      let collects = 0
      const worker = await Effect.runPromise(
        makeWithHandlers(
          store,
          {
            catalog: [{ catalog: parentCatalog }, { catalog: childCatalog }],
            operationResponseBudgetMillis: 100
          },
          {
            immutable: true,
            find: (catalog) =>
              catalog.name === parent.name
                ? {
                    catalog: parentCatalog,
                    fanOut: (bytes, context) =>
                      Effect.gen(function* () {
                        const payload = yield* decodeJobPayload(parent.payload, bytes)
                        seen.push(`fan-out:${payload}`)
                        const { builder, prepare } = makePlan(definition.children)
                        const plan = yield* prepare(context.jobId, [
                          builder.group("render", [{ key: "a", payload: "page" }])
                        ])
                        fault = "after-durable"
                        return plan
                      }),
                    collect: (bytes, context, results) =>
                      Effect.gen(function* () {
                        const payload = yield* decodeJobPayload(parent.payload, bytes)
                        const page = yield* bindResults(
                          definition.children,
                          results
                        ).page({
                          child: "render",
                          limit: 1
                        })
                        const [entry] = page.entries
                        if (entry?._tag !== "Completed") {
                          return yield* Effect.die("expected completed child result")
                        }
                        expect(DateTime.toEpochMillis(entry.result)).toBe(
                          DateTime.toEpochMillis(resultValue)
                        )
                        seen.push(`collect:${payload}:${context.nextFinalizationNumber}`)
                        if (++collects === 1) {
                          return yield* Effect.fail(
                            JobFailures.Retry({ code: codes.rejected })
                          )
                        }
                      })
                  }
                : {
                    catalog: childCatalog,
                    execute: (bytes) =>
                      decodeJobPayload(child.payload, bytes).pipe(
                        Effect.map((payload) => {
                          seen.push(`child:${payload}`)
                        }),
                        Effect.andThen(encodeResult(ResultSchema, resultValue))
                      )
                  }
          },
          {
            ...runtime(),
            preparePublish: (
              owner: Parameters<typeof flows.preparePublish>[0],
              plan: Parameters<typeof flows.preparePublish>[1]
            ) =>
              flows.preparePublish(owner, plan).pipe(
                Effect.map((command) => ({
                  ...command,
                  reconcile: command.reconcile.pipe(
                    Effect.tap((result) =>
                      Effect.sync(() => {
                        reconciliation.push(result._tag)
                      })
                    )
                  )
                }))
              )
          }
        )
      )
      const run = (queue: typeof parentQueue | typeof childQueue) =>
        Effect.runPromise(
          drainWithOptions({
            queue,
            localConcurrency: 1,
            claimLimitPerRun: 1,
            recoveryLimitPerRun: 1
          }).pipe(Effect.provideService(JobWorker, worker))
        )
      await run(parentQueue)
      expect(reconciliation).toEqual(["Applied"])
      expect(await state(id)).toMatchObject({
        state: "WaitingChildren",
        attempts: 0,
        outcomes: [null]
      })
      expect(await run(parentQueue)).toMatchObject({ _tag: "Idle", claimed: 0 })
      await run(childQueue)
      expect(await state(id)).toMatchObject({
        state: "Pending",
        phase: "Collect",
        outcomes: ["Completed"]
      })
      await run(parentQueue)
      expect(await state(id)).toMatchObject({
        state: "RetryScheduled",
        phase: "Collect",
        attempts: 1
      })
      await pool.query(`UPDATE ${tables.jobs} SET available_at=1 WHERE id=$1`, [id])
      await run(parentQueue)
      expect(await state(id)).toMatchObject({
        state: "Completed",
        phase: "Collect",
        attempts: 2
      })
      expect(seen).toEqual([
        "fan-out:report",
        "child:page",
        "collect:report:1",
        "collect:report:2"
      ])
    })

    test("requires the result at completion and reconciles exact bytes; collect pages the sealed outcomes", async () => {
      const root = await start("allSettled", 2, true)
      const publish = await root.make()
      await Effect.runPromise(publish.write)
      const active = await claimOne(childQueue.name, child.name)
      const body = input(active)
      await expect(Effect.runPromise(store.finalize(body))).rejects.toMatchObject({
        _tag: "JobStoreProtocolError"
      })
      expect(await state(root.id)).toMatchObject({
        state: "WaitingChildren",
        outcomes: [null, null]
      })
      const encoded = await Effect.runPromise(encodeResult(ResultSchema, resultValue))
      const wrong = await Effect.runPromise(
        encodeResult(ResultSchema, DateTime.makeUnsafe("2026-01-03T03:04:05Z"))
      )
      fault = "after-durable"
      expect(await Effect.runPromise(store.finalize(body, encoded))).toMatchObject({
        _tag: "Unknown"
      })
      expect(
        await Effect.runPromise(store.reconcileFinalization(body, encoded))
      ).toMatchObject({ _tag: "Applied" })
      expect(
        await Effect.runPromise(store.reconcileFinalization(body, wrong))
      ).toMatchObject({ _tag: "Unknown" })
      const remaining = await claimOne(childQueue.name, child.name)
      await Effect.runPromise(
        store.finalize(
          input(remaining, Lifecycle.JobFinalizations.Dead({ code: codes.rejected }))
        )
      )
      const collect = await claimOne(parentQueue.name, parent.name)
      const reader = makeReader((request) => flows.readPage(collect.ownership, request))
      const spec = { child: "render", result: ResultSchema, limit: 1 }
      const first = await Effect.runPromise(reader.page(spec))
      expect(first.entries).toHaveLength(1)
      const cursor = first.next
      expect(cursor).toBeDefined()
      if (cursor === undefined) {
        throw new Error("expected next cursor")
      }
      await expect(
        Effect.runPromise(reader.page({ ...spec, child: "other", cursor }))
      ).rejects.toMatchObject({ reason: "invalid-request" })
      const next = await Effect.runPromise(reader.page({ ...spec, cursor }))
      expect(next.next).toBeUndefined()
      expect([...first.entries, ...next.entries]).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            _tag: "Completed",
            result: resultValue,
            childJobId: active.ownership.jobId
          }),
          expect.objectContaining({
            _tag: "Failed",
            failureCode: codes.rejected,
            childJobId: remaining.ownership.jobId
          })
        ])
      )
    })

    test("refuses to invoke an ordinary handler on a flow root with the same catalog", async () => {
      const id = await enqueueRoot("allSettled")
      const catalog = { queue: parentQueue.name, name: parent.name, version: 1 }
      let called = false
      const worker = await Effect.runPromise(
        makeWithHandlers(
          store,
          { catalog: [{ catalog }], operationResponseBudgetMillis: 100 },
          {
            immutable: true,
            find: () => ({
              catalog,
              execute: () =>
                Effect.sync(() => {
                  called = true
                })
            })
          },
          runtime()
        )
      )
      await Effect.runPromise(
        drainWithOptions({
          queue: parentQueue,
          localConcurrency: 1,
          claimLimitPerRun: 1,
          recoveryLimitPerRun: 1
        }).pipe(Effect.provideService(JobWorker, worker))
      )
      expect(called).toBe(false)
      expect(await state(id)).toMatchObject({
        state: "Active",
        phase: "FanOut",
        attempts: 0
      })
      expect(await counts()).toEqual({ jobs: 1, payloads: 1, members: 0 })
    })

    test("lease recovery leaves retryable children pending and settles exhausted children once", async () => {
      const root = await start("allSettled", 2)
      const publish = await root.make()
      await Effect.runPromise(publish.write)
      const expireBoth = () =>
        pool.query(
          `UPDATE ${tables.jobs} SET lease_expires_at=1 WHERE queue=$1 AND state='Active'`,
          [childQueue.name]
        )
      await claimOne(childQueue.name, child.name)
      await claimOne(childQueue.name, child.name)
      await expireBoth()
      expect(await Effect.runPromise(store.recoverExpired(childQueue.name, 2))).toBe(2)
      expect(await state(root.id)).toMatchObject({
        state: "WaitingChildren",
        outcomes: [null, null]
      })
      await claimOne(childQueue.name, child.name)
      await claimOne(childQueue.name, child.name)
      await expireBoth()
      const recovered = await Effect.runPromise(
        Effect.forEach([1, 2], () => store.recoverExpired(childQueue.name, 2), {
          concurrency: "unbounded"
        })
      )
      expect(recovered[0]! + recovered[1]!).toBe(2)
      expect(await state(root.id)).toMatchObject({
        state: "Pending",
        phase: "Collect",
        version: 3,
        outcomes: ["Dead", "Dead"],
        attempts: 0
      })
      expect(
        (
          await pool.query(
            `SELECT job_id FROM ${history} WHERE kind='LeaseRecovery' AND state='Dead'`
          )
        ).rows
      ).toHaveLength(2)
    })

    test("publishes the full plan, parks the parent, and releases its collect claim once under concurrent completion", async () => {
      const root = await start("allSucceeded", 2)
      const publish = await root.make()
      expect(await Effect.runPromise(publish.write)).toMatchObject({ _tag: "Applied" })
      expect(await counts()).toEqual({ jobs: 3, payloads: 3, members: 2 })
      expect(await state(root.id)).toMatchObject({
        state: "WaitingChildren",
        phase: "WaitingChildren",
        lease_token: null,
        attempts: 0,
        version: 2,
        outcomes: [null, null]
      })
      expect(await claim(parentQueue.name, parent.name)).toMatchObject({ _tag: "Empty" })

      const [one, two] = await Promise.all([
        claimOne(childQueue.name, child.name),
        claimOne(childQueue.name, child.name)
      ])
      const results = await Effect.runPromise(
        Effect.forEach(
          [one, two, one],
          (child) => store.finalize(input(child)).pipe(Effect.result),
          { concurrency: "unbounded" }
        )
      )
      expect(results.filter((result) => result._tag === "Success")).toHaveLength(2)
      expect(results.filter((result) => result._tag === "Failure")).toEqual([
        expect.objectContaining({
          failure: expect.objectContaining({ _tag: "JobOwnershipLost" })
        })
      ])
      expect(await state(root.id)).toMatchObject({
        state: "Pending",
        phase: "Collect",
        attempts: 0,
        version: 3,
        outcomes: ["Completed", "Completed"]
      })
      const collect = await Promise.all([
        claim(parentQueue.name, parent.name),
        claim(parentQueue.name, parent.name)
      ])
      expect(collect.map((result) => result._tag).sort()).toEqual(["Claimed", "Empty"])
      expect(await Effect.runPromise(publish.reconcile)).toMatchObject({
        _tag: "Applied"
      })
      const log = await pool.query(`SELECT job_id,state,ordinal FROM ${history}`)
      expect(log.rows).toHaveLength(2)
      expect(log.rows.map((row) => row.job_id)).toEqual(
        expect.arrayContaining([one.ownership.jobId, two.ownership.jobId])
      )
      expect(
        log.rows.every((row) => row.state === "Completed" && Number(row.ordinal) === 1)
      ).toBe(true)
    })

    test("rolls back the entire batch if the final write fails, then accepts the same plan", async () => {
      const root = await start("allSettled", maximumChildren)
      const publish = await root.make()
      await pool.query(
        `ALTER TABLE ${tables.roots} ADD CONSTRAINT fixture_stop CHECK (phase = 'FanOut')`
      )
      await expect(Effect.runPromise(publish.write)).rejects.toMatchObject({
        commitKnowledge: "NotCommitted"
      })
      expect(await counts()).toEqual({ jobs: 1, payloads: 1, members: 0 })
      expect(await state(root.id)).toMatchObject({
        state: "Active",
        phase: "FanOut",
        attempts: 0,
        version: 1
      })
      await pool.query(`ALTER TABLE ${tables.roots} DROP CONSTRAINT fixture_stop`)
      expect(await Effect.runPromise(publish.write)).toMatchObject({ _tag: "Applied" })
      expect(await counts()).toEqual({
        jobs: maximumChildren + 1,
        payloads: maximumChildren + 1,
        members: maximumChildren
      })
    })

    test("reconciles an ambiguous publish by its own receipt, even for an empty plan", async () => {
      const root = await start("allSucceeded", 0)
      const publish = await root.make()
      const different = await root.make()
      fault = "before-send"
      expect(await Effect.runPromise(publish.write)).toMatchObject({ _tag: "Unknown" })
      expect(await Effect.runPromise(publish.reconcile)).toMatchObject({
        _tag: "StillOwned"
      })
      fault = "after-durable"
      expect(await Effect.runPromise(publish.write)).toMatchObject({ _tag: "Unknown" })
      expect(await state(root.id)).toMatchObject({
        state: "Pending",
        phase: "Collect",
        attempts: 0,
        version: 2,
        outcomes: []
      })
      expect(await Effect.runPromise(publish.reconcile)).toMatchObject({
        _tag: "Applied"
      })
      expect(await Effect.runPromise(different.reconcile)).toMatchObject({
        _tag: "OwnershipLost"
      })
      await expect(Effect.runPromise(different.write)).rejects.toMatchObject({
        _tag: "JobOwnershipLost"
      })
    })

    test("rolls back the last child, its membership outcome and its history if join sealing fails", async () => {
      const root = await start("allSettled", 1)
      const publish = await root.make()
      await Effect.runPromise(publish.write)
      const running = await claimOne(childQueue.name, child.name)
      await pool.query(
        `ALTER TABLE ${tables.roots} ADD CONSTRAINT fixture_stop CHECK (phase <> 'Collect')`
      )
      const finish = input(running)
      await expect(Effect.runPromise(store.finalize(finish))).rejects.toMatchObject({
        commitKnowledge: "NotCommitted"
      })
      expect(await state(root.id)).toMatchObject({
        state: "WaitingChildren",
        phase: "WaitingChildren",
        version: 2,
        outcomes: [null]
      })
      expect((await pool.query(`SELECT job_id FROM ${history}`)).rows).toEqual([])
      expect(await Effect.runPromise(store.reconcileFinalization(finish))).toMatchObject({
        _tag: "StillOwned"
      })
      await pool.query(`ALTER TABLE ${tables.roots} DROP CONSTRAINT fixture_stop`)
      expect(await Effect.runPromise(store.finalize(finish))).toMatchObject({
        _tag: "Applied"
      })
      expect(await state(root.id)).toMatchObject({
        state: "Pending",
        phase: "Collect",
        outcomes: ["Completed"]
      })
    })

    test.each(["allSettled", "allSucceeded"] as const)(
      "keeps retry nonterminal, waits for both children, and seals %s",
      async (policy) => {
        const root = await start(policy, 2)
        const publish = await root.make()
        await Effect.runPromise(publish.write)
        const one = await claimOne(childQueue.name, child.name)
        const two = await claimOne(childQueue.name, child.name)
        const retry = Lifecycle.JobFinalizations.Retry({ code: codes.rejected })
        await Effect.runPromise(store.finalize(input(one, retry)))
        expect(await state(root.id)).toMatchObject({
          state: "WaitingChildren",
          outcomes: [null, null]
        })
        await pool.query(`UPDATE ${tables.jobs} SET available_at=1 WHERE id=$1`, [
          one.ownership.jobId
        ])
        const again = await claimOne(childQueue.name, child.name)
        expect(again.ownership.jobId).toBe(one.ownership.jobId)
        const dead = Lifecycle.JobFinalizations.Dead({ code: codes.rejected })
        await Effect.runPromise(store.finalize(input(again, dead)))
        expect(await claim(parentQueue.name, parent.name)).toMatchObject({
          _tag: "Empty"
        })

        fault = "after-durable"
        const finish = input(two)
        expect(await Effect.runPromise(store.finalize(finish))).toMatchObject({
          _tag: "Unknown"
        })
        expect(await state(root.id)).toMatchObject(
          policy === "allSucceeded"
            ? {
                state: "Dead",
                phase: "JoinFailed",
                attempts: 0,
                version: 3,
                last_failure_code: "flow_child_failed"
              }
            : { state: "Pending", phase: "Collect", attempts: 0, version: 3 }
        )
        const outcomes = (await state(root.id)).outcomes
        expect(outcomes).toHaveLength(2)
        expect(outcomes).toEqual(expect.arrayContaining(["Completed", "Dead"]))
        expect(
          await Effect.runPromise(store.reconcileFinalization(finish))
        ).toMatchObject({ _tag: "Applied" })

        const pg = await makePublic()
        const definition = await Effect.runPromise(
          JobFlow.make({
            name: parent.name,
            payload: parent.payload,
            join: policy,
            children: { render: { job: child, queue: childQueue } }
          })
        )
        const inspect = () => Effect.runPromise(pg.inspect(definition, root.id))
        expect(Option.getOrThrow(await inspect())).toMatchObject({
          phase: policy === "allSucceeded" ? "JoinFailed" : "Collect",
          settled: 2
        })
        await pool.query(`UPDATE ${tables.roots} SET phase=$1 WHERE parent_job_id=$2`, [
          policy === "allSucceeded" ? "Collect" : "JoinFailed",
          root.id
        ])
        await expect(inspect()).rejects.toMatchObject({
          _tag: "FlowProgressReadError",
          reason: "invalid-artifact"
        })
      }
    )

    test("inspection distinguishes failed Collect from an impossible JoinFailed", async () => {
      const pg = await makePublic()
      const definition = await Effect.runPromise(
        JobFlow.make({
          name: parent.name,
          payload: parent.payload,
          join: "allSucceeded",
          children: { render: { job: child, queue: childQueue } }
        })
      )
      const root = await start("allSucceeded", 1)
      await Effect.runPromise((await root.make()).write)
      await Effect.runPromise(
        store.finalize(input(await claimOne(childQueue.name, child.name)))
      )
      const read = () => Effect.runPromise(pg.inspect(definition, root.id))
      expect(Option.getOrThrow(await read())).toMatchObject({
        phase: "Collect",
        state: "Pending",
        settled: 1
      })
      const dead = Lifecycle.JobFinalizations.Dead({ code: codes.rejected })
      await Effect.runPromise(
        store.finalize(input(await claimOne(parentQueue.name, parent.name), dead))
      )
      expect(Option.getOrThrow(await read())).toMatchObject({
        phase: "Collect",
        state: "Dead",
        settled: 1
      })
      await pool.query(
        `UPDATE ${tables.roots} SET phase='JoinFailed' WHERE parent_job_id=$1`,
        [root.id]
      )
      await expect(read()).rejects.toMatchObject({
        _tag: "FlowProgressReadError",
        reason: "invalid-artifact"
      })
    })

    test("refuses an expired parent lease without touching child storage", async () => {
      const root = await start("allSettled", 1)
      const publish = await root.make()
      await pool.query(`UPDATE ${tables.jobs} SET lease_expires_at=1 WHERE id=$1`, [
        root.id
      ])
      await expect(Effect.runPromise(publish.write)).rejects.toMatchObject({
        _tag: "JobOwnershipLost"
      })
      expect(await counts()).toEqual({ jobs: 1, payloads: 1, members: 0 })
    })
  }
)
