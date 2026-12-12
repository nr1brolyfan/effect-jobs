// The native mixed fixture uses the pinned PgClient.
// @effect-diagnostics unstableApiUsage:off
import { randomBytes, randomUUID } from "node:crypto"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import * as Pg from "@effect/sql-pg/PgClient"
import {
  Context,
  DateTime,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  Metric,
  Option,
  Redacted,
  References,
  Result,
  Schema,
  Tracer
} from "effect"
import { TestClock } from "effect/testing"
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
import type {
  EnqueueResult,
  InvalidJobInput,
  JobIntegrityConflict,
  JobPayloadCodecError,
  JobPolicyIncompatible
} from "../../src/JobContract.js"
import * as JobFlow from "../../src/JobFlow.js"
import { JobFailures } from "../../src/JobFailure.js"
import { JobId } from "../../src/JobId.js"
import type { InvalidOperationId } from "../../src/JobIdentity.js"
import * as Lifecycle from "../../src/JobLifecycle.js"
import { decodeJobPayload } from "../../src/JobPayloadCodec.js"
import { defaultPolicy } from "../../src/JobPolicy.js"
import * as Policy from "../../src/JobPolicy.js"
import * as Producer from "../../src/JobProducer.js"
import * as Queue from "../../src/JobQueue.js"
import * as Retry from "../../src/JobRetryPolicy.js"
import {
  FinalizationResult,
  JobOwnershipLost,
  type ClaimedJob
} from "../../src/JobStore.js"
import type { JobsTransactionClosed } from "../../src/JobTransaction.js"
import { JobWorker } from "../../src/JobWorker.js"
import { installedHandlers } from "../../src/internal/flow/Handlers.js"
import { makePlan, maximumChildren } from "../../src/internal/flow/Plan.js"
import { bindResults, encodeResult, makeReader } from "../../src/internal/flow/Results.js"
import { prepareRoot } from "../../src/internal/flow/Root.js"
import { insertPreparing } from "../../src/internal/JobTransaction.js"
import { WorkerCapability } from "../../src/internal/worker/Capability.js"
import { drainWithOptions } from "../../src/internal/worker/Drain.js"
import {
  addressKey,
  type FlowHandler,
  type JobHandler
} from "../../src/internal/worker/Handler.js"
import { makeWithHandlers } from "../../src/internal/worker/Runtime.js"
import * as Tables from "../../src/postgresql/PostgreSqlSchema.js"
import * as PostgreSqlFlow from "../../src/postgresql/PostgreSqlFlow.js"
import * as PostgreSqlJobs from "../../src/postgresql/PostgreSqlJobs.js"
import * as PostgreSqlMixed from "../../src/postgresql/PostgreSqlMixed.js"
import {
  PostgreSqlApplication,
  PostgreSqlFailure,
  PostgreSqlInvalidHandle,
  type ApplicationAdapter,
  type PostgreSqlError,
  type TransactionQuery
} from "../../src/postgresql/PostgreSqlTransaction.js"
import { makeHistoryWriter } from "../../src/postgresql/internal/AttemptHistory.js"
import * as Flow from "../../src/postgresql/internal/Flow.js"
import * as FlowProducer from "../../src/postgresql/internal/FlowProducer.js"
import { readyFlow } from "../../src/postgresql/internal/FlowReadiness.js"
import * as FlowSchema from "../../src/postgresql/internal/FlowSchema.js"
import {
  claimedRoute,
  makeMixedRouting,
  mixedClaimAttempts,
  routeKey,
  type MixedRoute
} from "../../src/postgresql/internal/MixedRouting.js"
import * as MixedSchema from "../../src/postgresql/internal/MixedSchema.js"
import * as MixedNative from "../../src/postgresql/internal/MixedNative.js"
import * as MixedWorker from "../../src/postgresql/internal/MixedWorker.js"
import { dbTimeSql } from "../../src/postgresql/internal/Rows.js"
import { makeOperators } from "../../src/postgresql/internal/Operators.js"
import { ready } from "../../src/postgresql/internal/Readiness.js"
import {
  makeCleanup,
  makeMixedStore,
  makeStore
} from "../../src/postgresql/internal/Store.js"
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
const rootRoute = {
  _tag: "Root",
  catalog: { queue: parentQueue.name, name: parent.name, version: parent.version }
} satisfies MixedRoute
const standaloneRoute = {
  _tag: "Standalone",
  catalog: { queue: childQueue.name, name: child.name, version: child.version }
} satisfies MixedRoute
const childRoute = {
  _tag: "Child",
  catalog: standaloneRoute.catalog,
  parent: rootRoute.catalog,
  alias: "render"
} satisfies MixedRoute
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
    let indexed: ReturnType<typeof makeMixedStore> | undefined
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
    beforeEach(async (context) => {
      fault = undefined
      await pool.query(`CREATE SCHEMA "${mapping.schema}"`)
      const layout = context.task.name.startsWith("mixed ") ? "mixed" : undefined
      if (layout === "mixed") {
        await pool.query(MixedSchema.migration(mapping))
      } else {
        await pool.query(Tables.migration(mapping))
        await pool.query(PostgreSqlFlow.migration(mapping))
      }
      await pool.query(Tables.attemptHistoryMigration(mapping))
      const source = App.source(pool)
      application = Adapter.make(source)
      production = FlowProducer.make(application, mapping, 100, layout)
      const flowAdapter = Adapter.make(source, () => {
        const current = fault
        fault = undefined
        return current
      })
      flows = Flow.make(flowAdapter, mapping, 100, layout)
      indexed =
        layout === "mixed"
          ? makeMixedStore(
              flowAdapter,
              tables.jobs,
              tables.payloads,
              100,
              flows,
              makeMixedRouting(tables, [rootRoute, standaloneRoute, childRoute])
            )
          : undefined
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
        (indexed ?? store).claim({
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

    test.each(["joined", "flow", "mixed"] as const)(
      "%s root enqueue observes the provisional result exactly once",
      async (path) => {
        const definition = await Effect.runPromise(
          JobFlow.make({ name: parent.name, payload: parent.payload, children: {} })
        )
        const request = {
          operation: "report.observe",
          operationId: "private-operation-id",
          queue: parentQueue,
          payload: "private-root-payload"
        }
        type Enqueue = (
          input: typeof request
        ) => Effect.Effect<
          EnqueueResult,
          | InvalidJobInput
          | InvalidOperationId
          | JobIntegrityConflict
          | JobPayloadCodecError
          | JobPolicyIncompatible
          | JobsTransactionClosed
          | PostgreSqlError
        >
        const spans: Tracer.NativeSpan[] = []
        const tracer = Tracer.make({
          span(options) {
            const span = new Tracer.NativeSpan(options)
            if (
              span.name === "effect-jobs.enqueue" ||
              span.name === "effect-jobs.enqueue-standalone"
            ) {
              spans.push(span)
            }
            return span
          }
        })
        const exercise = (
          run: <A, F>(
            body: (enqueue: Enqueue) => Effect.Effect<A, F>
          ) => Effect.Effect<A, InvalidJobInput | PostgreSqlError | F>
        ) =>
          Effect.gen(function* () {
            const rolledBack = yield* Effect.result(
              run((enqueue) =>
                Effect.gen(function* () {
                  expect((yield* enqueue(request))._tag).toBe("Inserted")
                  expect(spans.map((span) => span.attributes.get("jobs.result"))).toEqual(
                    ["Inserted"]
                  )
                  return yield* Effect.fail("abort-domain")
                })
              )
            )
            expect(rolledBack).toMatchObject({ _tag: "Failure", failure: "abort-domain" })
            expect(yield* Effect.promise(counts)).toEqual({
              jobs: 0,
              payloads: 0,
              members: 0
            })

            const inserted = yield* run((enqueue) => enqueue(request))
            expect(inserted._tag).toBe("Inserted")
            expect(yield* run((enqueue) => enqueue(request))).toEqual({
              _tag: "AlreadyPresent",
              jobId: inserted.jobId
            })
            // The provider can include row contents in its constraint error.
            yield* Effect.promise(() =>
              pool.query(
                `ALTER TABLE ${tables.jobs} ADD CHECK (operation_id <> 'private-refused-id')`
              )
            )
            const refused = yield* Effect.result(
              run((enqueue) => enqueue({ ...request, operationId: "private-refused-id" }))
            )
            expect(refused).toMatchObject({
              _tag: "Failure",
              failure: { _tag: "PostgreSqlFailure", commitKnowledge: "NotCommitted" }
            })
            const fields = {
              "jobs.operation": "enqueue",
              "jobs.phase": "provisional"
            }
            const insertedFields = {
              ...fields,
              "jobs.outcome": "success",
              "jobs.result": "Inserted"
            }
            const duplicateFields = { ...insertedFields, "jobs.result": "AlreadyPresent" }
            const failedFields = {
              ...fields,
              "jobs.outcome": "failure",
              "jobs.result": "none",
              "jobs.cause_kind": "failure",
              "jobs.reason_count_bucket": "1"
            }
            const expected = [
              insertedFields,
              insertedFields,
              duplicateFields,
              failedFields
            ]
            expect(spans.map((span) => Object.fromEntries(span.attributes))).toEqual(
              expected
            )
            for (const [index, span] of spans.entries()) {
              expect(span.name).toBe("effect-jobs.enqueue")
              expect(span.status._tag === "Ended" && span.status.exit).toEqual(Exit.void)
              expect(span.events).toEqual(
                index === 3
                  ? [
                      [
                        "effect-jobs operation completed",
                        expect.any(BigInt),
                        {
                          ...failedFields,
                          "effect.fiberId": expect.any(Number),
                          "effect.logLevel": "WARN"
                        }
                      ]
                    ]
                  : []
              )
            }
            const samples = yield* Metric.snapshot
            expect(
              samples
                .filter((sample) => sample.type === "Counter")
                .map((sample) => [sample.id, sample.attributes, sample.state.count])
            ).toEqual([
              ["effect_jobs_operation_total", insertedFields, 2],
              ["effect_jobs_operation_total", duplicateFields, 1],
              ["effect_jobs_operation_total", failedFields, 1]
            ])
            expect(yield* Effect.promise(counts)).toEqual({
              jobs: 1,
              payloads: 1,
              members: 0
            })
          }).pipe(
            Effect.withTracer(tracer),
            Effect.provideService(References.MinimumLogLevel, "Info"),
            Effect.provideService(Metric.MetricRegistry, new Map()),
            Effect.provideService(Metric.CurrentMetricAttributes, {
              "request.id": "private-metric-label"
            })
          )

        if (path === "mixed") {
          const runtimeRole = `flow_observe_${randomBytes(6).toString("hex")}`
          const password = randomBytes(24).toString("hex")
          await pool.query(`CREATE ROLE ${runtimeRole} LOGIN PASSWORD '${password}'`)
          try {
            await pool.query(`GRANT USAGE ON SCHEMA "${mapping.schema}" TO ${runtimeRole};
              GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA "${mapping.schema}" TO ${runtimeRole}`)
            await Effect.runPromise(
              Effect.gen(function* () {
                const client = yield* Pg.PgClient
                const mixed = yield* PostgreSqlMixed.make({
                  ...mapping,
                  client,
                  runtimeRole,
                  operationTimeout: Duration.seconds(2),
                  operationResponseBudget: Duration.millis(250)
                })
                yield* exercise((body) => mixed.withFlowTransaction(definition, body))
              }).pipe(
                Effect.provide(
                  Pg.layer({
                    host: "127.0.0.1",
                    port: pool.options.port!,
                    database: pool.options.database!,
                    username: runtimeRole,
                    password: Redacted.make(password),
                    maxConnections: 1,
                    connectTimeout: "2 seconds",
                    startupParameters: { statement_timeout: "2000" }
                  })
                )
              )
            )
          } finally {
            await pool.query(`DROP OWNED BY ${runtimeRole}; DROP ROLE ${runtimeRole}`)
          }
          return
        }
        const pg = await makePublic()
        await Effect.runPromise(
          exercise((body) =>
            path === "joined"
              ? application.applicationTransaction((handle) =>
                  pg.joinTransaction(handle, definition, body)
                )
              : pg.withTransaction(definition, body)
          )
        )
      }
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

    test("mixed runtime shares a queue and worker across standalone jobs and two parent versions", async () => {
      await Effect.runPromise(
        Effect.gen(function* () {
          const entered = yield* Deferred.make<void>()
          const release = yield* Deferred.make<void>()
          const calls: Array<string> = []
          const claimReceipts: Array<string> = []
          const settlementReceipts: Array<string> = []
          const catalog = {
            queue: childQueue.name,
            name: child.name,
            version: child.version
          }
          const record = Effect.fnUntraced(function* (label: string) {
            calls.push(label)
            if (calls.length === 1) {
              yield* Deferred.succeed(entered, undefined)
              yield* Deferred.await(release)
            }
          })
          const standalone = {
            route: { _tag: "Standalone", catalog } satisfies MixedRoute,
            handler: {
              catalog,
              execute: (bytes) =>
                decodeJobPayload(child.payload, bytes).pipe(
                  Effect.flatMap((payload) => record(`standalone:${payload}`))
                )
            } satisfies JobHandler
          }
          const entries: Array<{
            readonly route: MixedRoute
            readonly handler: JobHandler | FlowHandler
          }> = [standalone]
          const roots = yield* Effect.forEach([1, 2], (version) =>
            Effect.gen(function* () {
              const definition = yield* JobFlow.make({
                name: parent.name,
                version,
                payload: parent.payload,
                children: {
                  render: { job: child, queue: childQueue, result: Schema.Int }
                }
              })
              const handlers = yield* JobFlow.handlers(definition, parentQueue, {
                fanOut: (parentInput, plan) =>
                  Effect.succeed([
                    plan.group("render", [{ key: "page", payload: parentInput.payload }])
                  ]),
                collect: (_input, results) =>
                  results.page({ child: "render", limit: 1 }).pipe(
                    Effect.tap((page) =>
                      Effect.sync(() => {
                        expect(page.entries).toMatchObject([
                          { _tag: "Completed", result: version }
                        ])
                      })
                    ),
                    Effect.asVoid
                  ),
                children: {
                  render: (childInput) =>
                    record(`child-v${version}:${childInput.payload}`).pipe(
                      Effect.tap(() =>
                        Effect.sync(() => {
                          if (version === 2) {
                            fault = "after-durable"
                          }
                        })
                      ),
                      Effect.as(version)
                    )
                }
              })
              const installed = installedHandlers(handlers)
              const rootHandler = installed?.handlers[0]
              const childHandler = installed?.handlers[1]
              if (
                installed === undefined ||
                rootHandler === undefined ||
                childHandler === undefined
              ) {
                return yield* Effect.die("expected one root and one child handler")
              }
              entries.push(
                {
                  route: { _tag: "Root", catalog: installed.parent },
                  handler: rootHandler
                },
                {
                  route: {
                    _tag: "Child",
                    catalog,
                    parent: installed.parent,
                    alias: "render"
                  },
                  handler: childHandler
                }
              )
              const root = yield* production.withTransaction(
                { name: definition.name, version, join: definition.join },
                (tx) =>
                  insertPreparing(
                    tx,
                    prepareRoot(definition, {
                      operation: "report.mixed",
                      operationId: `v${version}`,
                      queue: parentQueue,
                      payload: `page-v${version}`
                    })
                  )
              )
              return root.jobId
            })
          )
          const adapter = Adapter.make(App.source(pool), () => {
            const current = fault
            fault = undefined
            return current
          })
          const flow = Flow.make(adapter, mapping, 250, "mixed")
          let loseClaim = false
          const build = (selected: ReadonlyArray<(typeof entries)[number]>) => {
            const byRoute = new Map(
              selected.map((entry) => [routeKey(entry.route), entry.handler])
            )
            const byAddress = new Map(
              selected.map((entry) => [addressKey(entry.handler.catalog), entry.handler])
            )
            const mixed = makeMixedRouting(
              tables,
              selected.map((entry) => entry.route)
            )
            const storage = makeMixedStore(
              adapter,
              tables.jobs,
              tables.payloads,
              250,
              flow,
              mixed
            )
            return makeWithHandlers(
              {
                ...storage,
                claim: (request) =>
                  Effect.suspend(() => {
                    if (loseClaim) {
                      loseClaim = false
                      fault = "after-durable"
                    }
                    return storage.claim(request)
                  }),
                reconcileClaim: (token) =>
                  storage.reconcileClaim(token).pipe(
                    Effect.tap((result) =>
                      Effect.sync(() => {
                        claimReceipts.push(result._tag)
                      })
                    )
                  )
              },
              {
                catalog: [...byAddress.values()],
                operationResponseBudgetMillis: 250,
                claimOwnsResponseBudget: true
              },
              {
                immutable: true,
                find: (address) => byAddress.get(addressKey(address)),
                findClaim: (address, claim) => {
                  const route = claimedRoute(claim)
                  return route !== undefined &&
                    addressKey(route.catalog) === addressKey(address)
                    ? byRoute.get(routeKey(route))
                    : undefined
                }
              },
              {
                ...flow,
                finalizeResult: storage.finalize,
                reconcileResult: (request, result) =>
                  storage.reconcileFinalization(request, result).pipe(
                    Effect.tap((reconciled) =>
                      Effect.sync(() => {
                        settlementReceipts.push(reconciled._tag)
                      })
                    )
                  )
              }
            )
          }
          const worker = yield* build(entries)
          const standaloneOnly = yield* build([standalone])
          const drain = (
            runtime: typeof worker,
            queue: typeof parentQueue | typeof childQueue,
            limit: number
          ) =>
            drainWithOptions({
              queue,
              localConcurrency: 1,
              claimLimitPerRun: limit,
              recoveryLimitPerRun: 1
            }).pipe(Effect.provideService(JobWorker, runtime))
          expect(yield* drain(worker, parentQueue, 2)).toMatchObject({ claimed: 2 })
          const jobs = () =>
            pool
              .query(
                `SELECT id,state,lease_token,lifecycle_version FROM ${tables.jobs} WHERE queue=$1 ORDER BY id`,
                [childQueue.name]
              )
              .then((result) => result.rows)
          const before = yield* Effect.promise(jobs)
          expect(before).toHaveLength(2)
          expect(yield* drain(standaloneOnly, childQueue, 1)).toMatchObject({
            _tag: "Idle",
            claimed: 0
          })
          expect(yield* Effect.promise(jobs)).toEqual(before)
          const standaloneProducer = yield* Producer.make("report.mixed-standalone").pipe(
            Producer.withSlot("render", child, { queue: childQueue })
          )
          yield* production.withTransaction(undefined, (tx) =>
            standaloneProducer.enqueueInTransaction(tx, {
              slot: "render",
              operationId: "standalone",
              payload: "page-ordinary",
              availableAt: DateTime.makeUnsafe("2026-01-01T00:00:00Z")
            })
          )
          loseClaim = true
          const running = yield* Effect.forkChild(drain(worker, childQueue, 3))
          yield* Deferred.await(entered).pipe(Effect.timeout("3 seconds"))
          expect(calls).toEqual(["standalone:page-ordinary"])
          const sem = yield* worker[WorkerCapability].permits({
            queue: childQueue,
            localConcurrency: 1
          })
          expect(yield* sem.withPermitsIfAvailable(1)(Effect.void)).toEqual(Option.none())
          expect(
            (yield* Effect.promise(jobs)).filter((row) => row.state === "Active")
          ).toHaveLength(1)
          yield* Deferred.succeed(release, undefined)
          expect(yield* Fiber.join(running)).toMatchObject({ claimed: 3 })
          expect([...calls].sort()).toEqual([
            "child-v1:page-v1",
            "child-v2:page-v2",
            "standalone:page-ordinary"
          ])
          expect(claimReceipts).toEqual(["Owned"])
          expect(settlementReceipts).toEqual(["Applied"])
          expect(yield* drain(worker, parentQueue, 2)).toMatchObject({ claimed: 2 })
          for (const root of roots) {
            expect(yield* Effect.promise(() => state(root))).toMatchObject({
              state: "Completed",
              outcomes: ["Completed"]
            })
          }
        })
      )
    })

    for (const layout of ["flow", "mixed"]) {
      test.each(["allSettled", "allSucceeded"] as const)(
        `${layout} rechecks expiry after locking without settling a live child (%s)`,
        async (join) => {
          const root = await start(join, 3)
          await Effect.runPromise((await root.make()).write)
          const cutoff = 2_000_000_000_000
          for (const offset of [0, 1, "invalid"] as const) {
            const active = await claimOne(childQueue.name, child.name)
            const id = active.ownership.jobId
            await pool.query(
              `UPDATE ${tables.jobs} SET lease_expires_at=$2,stalled_count=$3 WHERE id=$1`,
              [id, cutoff, defaultPolicy.maxStalledCount]
            )
            const recover = async (delta: number) => {
              let reads = 0
              const controlled: ApplicationAdapter = {
                ...application,
                ownedTransaction: (body) =>
                  application.ownedTransaction((tx) =>
                    body({
                      query: (text, values) =>
                        text === dbTimeSql
                          ? Effect.succeed([
                              { now: String(cutoff + (reads++ === 0 ? 0 : delta)) }
                            ])
                          : tx.query(text, values)
                    })
                  )
              }
              const storage =
                layout === "mixed"
                  ? makeMixedStore(
                      controlled,
                      tables.jobs,
                      tables.payloads,
                      100,
                      flows,
                      makeMixedRouting(tables, [childRoute])
                    )
                  : makeStore(
                      controlled,
                      tables.jobs,
                      tables.payloads,
                      100,
                      undefined,
                      flows,
                      rootRoute.catalog
                    )
              const count = await Effect.runPromise(
                storage.recoverExpired(childQueue.name, 1)
              )
              expect(reads).toBe(2)
              return count
            }
            const read = async () =>
              (await pool.query(`SELECT * FROM ${tables.jobs} WHERE id=$1`, [id])).rows[0]
            const before = await read()
            const parentBefore = await state(root.id)
            expect(await recover(-1)).toBe(0)
            expect(await read()).toEqual(before)
            expect(await state(root.id)).toEqual(parentBefore)
            if (offset === "invalid") {
              await pool.query(`UPDATE ${tables.jobs} SET policy='{}' WHERE id=$1`, [id])
              expect(await recover(0)).toBe(1)
              expect(await read()).toMatchObject({ state: "Isolated" })
            } else {
              expect(await recover(offset)).toBe(1)
              expect(await read()).toMatchObject({ state: "Dead" })
            }
          }
          expect(await state(root.id)).toMatchObject({
            phase: join === "allSettled" ? "Collect" : "JoinFailed",
            outcomes: expect.arrayContaining(["Dead", "Isolated"])
          })
        }
      )
    }

    test("mixed recovery scopes expiry selection before the limit and seals only its last child", async () => {
      const root = await start("allSucceeded", 1)
      await Effect.runPromise((await root.make()).write)
      const linked = await claimOne(childQueue.name, child.name)
      const standaloneProducer = await Effect.runPromise(
        Producer.make("report.recover-ordinary").pipe(
          Producer.withSlot("render", child, { queue: childQueue })
        )
      )
      const ordinary = await Effect.runPromise(
        production.withTransaction(undefined, (tx) =>
          standaloneProducer.enqueueInTransaction(tx, {
            slot: "render",
            operationId: "ordinary",
            payload: "standalone"
          })
        )
      )
      expect((await claimOne(childQueue.name, child.name)).ownership.jobId).toBe(
        ordinary.jobId
      )
      const childId = linked.ownership.jobId
      // The unsupported child sorts first and is already at its stall limit.
      await pool.query(
        `UPDATE ${tables.jobs} SET lease_expires_at=1,stalled_count=$2 WHERE id=$1`,
        [childId, defaultPolicy.maxStalledCount]
      )
      await pool.query(`UPDATE ${tables.jobs} SET lease_expires_at=2 WHERE id=$1`, [
        ordinary.jobId
      ])
      const read = async (id: string) =>
        (
          await pool.query(
            `SELECT state,lease_token,lease_expires_at,stalled_count::int,attempts_made::int,lifecycle_version
         FROM ${tables.jobs} WHERE id=$1`,
            [id]
          )
        ).rows[0]
      const before = await read(childId)
      const catalog = { queue: childQueue.name, name: child.name, version: child.version }
      const recover = (route: MixedRoute, adapter = application) =>
        Effect.runPromise(
          makeMixedStore(
            adapter,
            tables.jobs,
            tables.payloads,
            100,
            flows,
            makeMixedRouting(tables, [route])
          ).recoverExpired(childQueue.name, 1)
        )

      expect(await recover({ _tag: "Standalone", catalog })).toBe(1)
      expect(await read(childId)).toEqual(before)
      expect(await read(ordinary.jobId)).toMatchObject({
        state: "Pending",
        lease_token: null,
        stalled_count: 1,
        attempts_made: 0
      })
      expect(await state(root.id)).toMatchObject({
        phase: "WaitingChildren",
        outcomes: [null]
      })

      const lostAck = Adapter.make(App.source(pool), () => "after-durable")
      await expect(recover(childRoute, lostAck)).rejects.toMatchObject({
        _tag: "PostgreSqlFailure",
        commitKnowledge: "Unknown"
      })
      expect(await read(childId)).toMatchObject({
        state: "Dead",
        lease_token: null,
        stalled_count: defaultPolicy.maxStalledCount + 1,
        attempts_made: 0
      })
      expect(await state(root.id)).toMatchObject({
        phase: "JoinFailed",
        state: "Dead",
        outcomes: ["Dead"]
      })
      expect(await recover(childRoute)).toBe(0)
    })

    test("mixed retired child route preserves pending, retrying and expired work until restored", async () => {
      const root = await start("allSucceeded", 3)
      await Effect.runPromise((await root.make()).write)
      const full = indexed!
      const expired = await claimOne(childQueue.name, child.name)
      const retrying = await claimOne(childQueue.name, child.name)
      expect(
        await Effect.runPromise(
          full.finalize(
            input(retrying, Lifecycle.JobFinalizations.Retry({ code: codes.rejected }))
          )
        )
      ).toMatchObject({ _tag: "Applied" })
      await pool.query(`UPDATE ${tables.jobs} SET lease_expires_at=1 WHERE id=$1`, [
        expired.ownership.jobId
      ])
      await pool.query(
        `UPDATE ${tables.jobs} SET available_at=1 WHERE id IN (SELECT child_job_id FROM ${tables.members})`
      )
      const children = async () =>
        (
          await pool.query(
            `SELECT m.child_job_id,m.outcome,j.state,j.attempts_made,j.stalled_count,
               j.lifecycle_version,j.available_at,j.lease_token,j.lease_expires_at
             FROM ${tables.members} m JOIN ${tables.jobs} j ON j.id=m.child_job_id
             ORDER BY m.ordinal`
          )
        ).rows
      const before = await children()
      expect(before).toHaveLength(3)
      expect(before.map((row) => row.state)).toEqual(
        expect.arrayContaining(["Active", "Pending", "RetryScheduled"])
      )
      const rootBefore = await state(root.id)
      const enqueue = await Effect.runPromise(
        Producer.make("report.retired-route").pipe(
          Producer.withSlot("render", child, { queue: childQueue })
        )
      )
      const standalone = await Effect.runPromise(
        production.withTransaction(undefined, (tx) =>
          enqueue.enqueueInTransaction(tx, {
            slot: "render",
            operationId: "still-installed",
            payload: "standalone",
            availableAt: DateTime.makeUnsafe(2)
          })
        )
      )
      const reduced = makeMixedStore(
        application,
        tables.jobs,
        tables.payloads,
        250,
        flows,
        makeMixedRouting(tables, [standaloneRoute])
      )
      const claimReduced = () =>
        Effect.runPromise(
          reduced.claim({
            queue: childQueue.name,
            supportedCatalog: [standaloneRoute.catalog],
            leaseToken: randomUUID()
          })
        )
      expect(await Effect.runPromise(reduced.recoverExpired(childQueue.name, 1))).toBe(0)
      expect(await claimReduced()).toMatchObject({
        _tag: "Claimed",
        claim: { ownership: { jobId: standalone.jobId } }
      })
      expect(await claimReduced()).toMatchObject({ _tag: "Empty" })
      expect(await children()).toEqual(before)
      expect(await state(root.id)).toEqual(rootBefore)

      expect(await Effect.runPromise(full.recoverExpired(childQueue.name, 1))).toBe(1)
      const completed = new Set<string>()
      for (const _ of before) {
        const claimed = await claimOne(childQueue.name, child.name)
        expect(claimedRoute(claimed)).toEqual(childRoute)
        expect(await Effect.runPromise(full.finalize(input(claimed)))).toMatchObject({
          _tag: "Applied"
        })
        completed.add(claimed.ownership.jobId)
      }
      expect(completed).toEqual(new Set(before.map((row) => row.child_job_id)))
      expect(await state(root.id)).toMatchObject({
        state: "Pending",
        phase: "Collect",
        outcomes: ["Completed", "Completed", "Completed"]
      })
    })

    test.each([1, mixedClaimAttempts])(
      "mixed claim selects valid work past %i corrupt route hints",
      async (corruptCount) => {
        const root = await start("allSettled", corruptCount + 1)
        await Effect.runPromise((await root.make()).write)
        const members = await pool.query(
          `SELECT child_job_id FROM ${tables.members} ORDER BY ordinal`
        )
        const healthy = members.rows.at(-1)?.child_job_id
        expect(healthy).toBeDefined()
        // The persisted route still indexes these jobs as "render"; the edge no
        // longer attests to that route. Place the valid child after all mismatches.
        await pool.query(
          `UPDATE ${tables.members} SET alias='different' WHERE ordinal < $1`,
          [corruptCount]
        )
        await pool.query(
          `UPDATE ${tables.jobs} j SET available_at=m.ordinal+1
           FROM ${tables.members} m WHERE m.child_job_id=j.id`
        )
        const storage = makeMixedStore(
          application,
          tables.jobs,
          tables.payloads,
          250,
          flows,
          makeMixedRouting(tables, [childRoute])
        )
        const leaseToken = randomUUID()
        const claimed = await Effect.runPromise(
          storage.claim({
            queue: childQueue.name,
            supportedCatalog: [childRoute.catalog],
            leaseToken
          })
        )
        expect(claimed).toMatchObject({
          _tag: "Claimed",
          claim: { ownership: { jobId: healthy, leaseToken } }
        })
        expect(
          await Effect.runPromise(
            storage.claim({
              queue: childQueue.name,
              supportedCatalog: [childRoute.catalog],
              leaseToken: randomUUID()
            })
          )
        ).toMatchObject({ _tag: "Empty" })
        expect(
          (
            await pool.query(
              `SELECT j.state,j.lease_token,j.lifecycle_version::int AS version,
                 j.available_at::int AS available_at,m.outcome
             FROM ${tables.jobs} j JOIN ${tables.members} m ON m.child_job_id=j.id
             WHERE m.ordinal < $1 ORDER BY m.ordinal`,
              [corruptCount]
            )
          ).rows
        ).toEqual(
          Array.from({ length: corruptCount }, (_, ordinal) => ({
            state: "Pending",
            lease_token: null,
            version: 0,
            available_at: ordinal + 1,
            outcome: null
          }))
        )
        expect(await state(root.id)).toMatchObject({
          state: "WaitingChildren",
          phase: "WaitingChildren",
          outcomes: Array.from({ length: corruptCount + 1 }, () => null)
        })
      }
    )

    test("mixed recovery signals an installed route with a broken slot without blocking healthy work", async () => {
      const root = await start("allSettled", 2)
      await Effect.runPromise((await root.make()).write)
      const bad = await claimOne(childQueue.name, child.name)
      const good = await claimOne(childQueue.name, child.name)
      await pool.query(
        `UPDATE ${tables.jobs} SET slot='broken',lease_expires_at=1 WHERE id=$1`,
        [bad.ownership.jobId]
      )
      await pool.query(`UPDATE ${tables.jobs} SET lease_expires_at=2 WHERE id=$1`, [
        good.ownership.jobId
      ])
      const registry = new Map()
      const run = Effect.provideService(Metric.MetricRegistry, registry)
      const recover = (storage: NonNullable<typeof indexed>) =>
        Effect.runPromise(storage.recoverExpired(childQueue.name, 1).pipe(run))
      const foreign = makeMixedStore(
        application,
        tables.jobs,
        tables.payloads,
        100,
        flows,
        makeMixedRouting(tables, [standaloneRoute])
      )
      expect(await recover(foreign)).toBe(0)
      expect(await Effect.runPromise(Metric.snapshot.pipe(run))).toEqual([])
      expect(await recover(indexed!)).toBe(1)
      expect(await recover(indexed!)).toBe(0)
      expect(await Effect.runPromise(Metric.snapshot.pipe(run))).toMatchObject([
        { id: "effect_jobs_mixed_expiry_repair_total", state: { count: 2 } }
      ])
      expect(
        (
          await pool.query(`SELECT state,lease_token FROM ${tables.jobs} WHERE id=$1`, [
            bad.ownership.jobId
          ])
        ).rows[0]
      ).toEqual({ state: "Active", lease_token: bad.ownership.leaseToken })
      expect(await state(root.id)).toMatchObject({
        phase: "WaitingChildren",
        outcomes: [null, null]
      })
    })

    test("mixed recovery skips a corrupt expired child ahead of valid work at limit one", async () => {
      const root = await start("allSettled", 2)
      await Effect.runPromise((await root.make()).write)
      const corrupt = await claimOne(childQueue.name, child.name)
      const healthy = await claimOne(childQueue.name, child.name)
      await pool.query(
        `UPDATE ${tables.members} SET alias='different' WHERE child_job_id=$1`,
        [corrupt.ownership.jobId]
      )
      await pool.query(
        `UPDATE ${tables.jobs} SET lease_expires_at=CASE WHEN id=$1 THEN 1 ELSE 2 END WHERE id IN ($1,$2)`,
        [corrupt.ownership.jobId, healthy.ownership.jobId]
      )
      expect(await Effect.runPromise(indexed!.recoverExpired(childQueue.name, 1))).toBe(1)
      const [old, recovered] = (
        await pool.query(
          `SELECT state,lease_token,stalled_count::int FROM ${tables.jobs}
           WHERE id IN ($1,$2) ORDER BY id=$1 DESC`,
          [corrupt.ownership.jobId, healthy.ownership.jobId]
        )
      ).rows
      expect(old).toEqual({
        state: "Active",
        lease_token: corrupt.ownership.leaseToken,
        stalled_count: 0
      })
      expect(recovered).toEqual({ state: "Pending", lease_token: null, stalled_count: 1 })
      expect(await state(root.id)).toMatchObject({
        phase: "WaitingChildren",
        outcomes: [null, null]
      })
    })

    test("mixed contention never reconciles or reports idle, and concurrent claims lease distinct jobs", async () => {
      const enqueue = await Effect.runPromise(
        Producer.make("report.contention").pipe(
          Producer.withSlot("render", child, { queue: childQueue })
        )
      )
      const ids = await Effect.runPromise(
        Effect.forEach(
          Array.from({ length: mixedClaimAttempts + 2 }, (_, index) => index),
          (index) =>
            production
              .withTransaction(undefined, (tx) =>
                enqueue.enqueueInTransaction(tx, {
                  slot: "render",
                  operationId: String(index),
                  payload: "work",
                  availableAt: DateTime.makeUnsafe(100 + index)
                })
              )
              .pipe(Effect.map((result) => result.jobId))
        )
      )
      const storage = indexed!
      const budget = 100
      let reconciliations = 0
      let executions = 0
      const worker = await Effect.runPromise(
        makeWithHandlers(
          {
            ...storage,
            reconcileClaim: (token) =>
              Effect.suspend(() => {
                reconciliations++
                return storage.reconcileClaim(token)
              })
          },
          {
            catalog: [standaloneRoute],
            operationResponseBudgetMillis: budget,
            claimOwnsResponseBudget: true
          },
          {
            immutable: true,
            find: (catalog) => ({
              catalog,
              execute: () =>
                Effect.sync(() => {
                  executions++
                })
            })
          }
        )
      )
      const drain = () =>
        Effect.runPromise(
          drainWithOptions({
            queue: childQueue,
            localConcurrency: 1,
            claimLimitPerRun: 1,
            recoveryLimitPerRun: 1
          }).pipe(Effect.provideService(JobWorker, worker))
        )
      const blocker = await pool.connect()
      try {
        await blocker.query("BEGIN")
        await blocker.query(
          `SELECT id FROM ${tables.jobs} WHERE id=ANY($1::text[]) FOR UPDATE`,
          [ids.slice(0, mixedClaimAttempts)]
        )
        expect(await drain()).toMatchObject({
          _tag: "Backoff",
          phase: "claim",
          claimed: 0
        })
        expect({ reconciliations, executions }).toEqual({
          reconciliations: 0,
          executions: 0
        })
        expect(
          (
            await pool.query(
              `SELECT state,lease_token,lifecycle_version FROM ${tables.jobs}`
            )
          ).rows.every(
            (row) =>
              row.state === "Pending" &&
              row.lease_token === null &&
              Number(row.lifecycle_version) === 0
          )
        ).toBe(true)
      } finally {
        await blocker.query("ROLLBACK")
        blocker.release()
      }
      const collision = await pool.connect()
      const left = randomUUID()
      const right = randomUUID()
      const request = (leaseToken: string) => ({
        queue: childQueue.name,
        supportedCatalog: [standaloneRoute.catalog],
        leaseToken
      })
      try {
        await collision.query("BEGIN")
        await collision.query(`SELECT id FROM ${tables.jobs} WHERE id=$1 FOR UPDATE`, [
          ids[0]
        ])
        const claims = await Promise.all(
          [left, right].map((token) => Effect.runPromise(storage.claim(request(token))))
        )
        const actual = claims
          .flatMap((result) =>
            result._tag === "Claimed" ? [result.claim.ownership.jobId] : []
          )
          .sort()
        expect(actual).toEqual(ids.slice(1, 3).sort())
        expect(
          (
            await pool.query(
              `SELECT lease_token FROM ${tables.jobs} WHERE state='Active' ORDER BY lease_token`
            )
          ).rows
        ).toEqual([left, right].sort().map((token) => ({ lease_token: token })))
        for (const token of [left, right]) {
          const observed = await Effect.runPromise(storage.reconcileClaim(token))
          expect(observed._tag === "Owned" && claimedRoute(observed.claim)).toEqual(
            standaloneRoute
          )
        }
      } finally {
        await collision.query("ROLLBACK")
        collision.release()
      }
    })

    test("mixed rejects stale previews and false route hints before leasing or recovering", async () => {
      const root = await start("allSettled", 2)
      await Effect.runPromise((await root.make()).write)
      const [old, next] = (
        await pool.query(
          `SELECT child_job_id AS id FROM ${tables.members} ORDER BY ordinal`
        )
      ).rows
      const now = Number(
        (
          await pool.query(
            "SELECT floor(extract(epoch FROM clock_timestamp())*1000)::bigint AS now"
          )
        ).rows[0].now
      )
      await pool.query(`UPDATE ${tables.jobs} SET available_at=1 WHERE id=$1`, [old.id])
      // Pause the real statement after the candidate has been read, before LockRows.
      // An update on a second session must invalidate the fixed candidate in this snapshot.
      let gated = false
      const observed: typeof application = {
        ...application,
        ownedTransaction: (body) =>
          application.ownedTransaction((query) =>
            body({
              query: (sql, params) =>
                Effect.suspend(() => {
                  if (!gated && sql.includes("FROM candidate c JOIN")) {
                    gated = true
                    return query.query(
                      sql.replace(
                        "FROM candidate c JOIN",
                        "FROM (SELECT candidate.*,pg_advisory_xact_lock(7303191) FROM candidate) c JOIN"
                      ),
                      params
                    )
                  }
                  return query.query(sql, params)
                })
            })
          )
      }
      const selection = makeMixedRouting(tables, [childRoute])
      const indexed = makeMixedStore(
        observed,
        tables.jobs,
        tables.payloads,
        2_000,
        flows,
        selection
      )
      const claimChild = (storage: typeof indexed) =>
        Effect.runPromise(
          storage.claim({
            queue: childQueue.name,
            supportedCatalog: [childRoute.catalog],
            leaseToken: randomUUID()
          })
        )
      const gate = await pool.connect()
      await gate.query("SELECT pg_advisory_lock(7303191)")
      const claiming = Effect.runPromiseExit(
        indexed.claim({
          queue: childQueue.name,
          supportedCatalog: [childRoute.catalog],
          leaseToken: randomUUID()
        })
      )
      try {
        const deadline = performance.now() + 1_000
        for (;;) {
          const waiting = await gate.query(`SELECT 1 FROM pg_locks
            WHERE locktype='advisory' AND classid=0 AND objid=7303191 AND objsubid=1 AND NOT granted`)
          if (waiting.rowCount !== 0) {
            break
          }
          expect(performance.now()).toBeLessThan(deadline)
          await delay(5)
        }
        await gate.query(
          `UPDATE ${tables.jobs} SET lifecycle_version=lifecycle_version+1 WHERE id=$1`,
          [old.id]
        )
      } finally {
        await gate.query("SELECT pg_advisory_unlock(7303191)")
        gate.release()
      }
      const exit = await claiming
      if (exit._tag === "Failure") {
        throw new Error("expected the next candidate to be claimable", {
          cause: exit.cause
        })
      }
      const result = exit.value
      expect(result._tag === "Claimed" && result.claim.ownership.jobId).toBe(next.id)
      expect(
        (
          await pool.query(
            `SELECT state,lease_token,lifecycle_version FROM ${tables.jobs} WHERE id=$1`,
            [old.id]
          )
        ).rows[0]
      ).toMatchObject({ state: "Pending", lease_token: null, lifecycle_version: "1" })
      await pool.query(`UPDATE ${tables.jobs} SET available_at=$2 WHERE id=$1`, [
        old.id,
        now + 60_000
      ])

      const valid = makeMixedStore(
        application,
        tables.jobs,
        tables.payloads,
        250,
        flows,
        selection
      )
      if (result._tag !== "Claimed") {
        throw new Error("expected a linked lease")
      }
      const retryNotBefore = now + 90_000
      expect(
        await Effect.runPromise(
          valid.finalize(
            input(
              result.claim,
              Lifecycle.JobFinalizations.Retry({
                code: codes.rejected,
                retryNotBefore
              })
            )
          )
        )
      ).toMatchObject({ _tag: "Applied" })
      expect(
        (
          await pool.query(
            `SELECT state,available_at,mixed_route_key FROM ${tables.jobs} WHERE id=$1`,
            [next.id]
          )
        ).rows[0]
      ).toMatchObject({
        state: "RetryScheduled",
        available_at: String(retryNotBefore),
        mixed_route_key: childRoute
      })
      expect(await claimChild(valid)).toMatchObject({ _tag: "Empty" })

      const falseRoute = {
        ...childRoute,
        parent: { ...childRoute.parent, version: 2 }
      } satisfies MixedRoute
      await expect(
        pool.query(`UPDATE ${tables.jobs} SET mixed_route_key=$2 WHERE id=$1`, [
          old.id,
          routeKey(falseRoute)
        ])
      ).rejects.toMatchObject({ code: "23514" })
      // Privileged fixture deliberately installs a structurally valid but untrue hint.
      await pool.query(`ALTER TABLE ${tables.jobs} DISABLE TRIGGER mixed_route_immutable`)
      await pool.query(
        `UPDATE ${tables.jobs} SET mixed_route_key=$2,available_at=1 WHERE id=$1`,
        [old.id, routeKey(falseRoute)]
      )
      await pool.query(`ALTER TABLE ${tables.jobs} ENABLE TRIGGER mixed_route_immutable`)
      const foreign = makeMixedStore(
        application,
        tables.jobs,
        tables.payloads,
        250,
        flows,
        makeMixedRouting(tables, [falseRoute])
      )
      expect(await claimChild(foreign)).toMatchObject({ _tag: "Empty" })
      await pool.query(
        `UPDATE ${tables.jobs} SET state='Active',lease_token=$2,lease_expires_at=1 WHERE id=$1`,
        [old.id, randomUUID()]
      )
      expect(await Effect.runPromise(foreign.recoverExpired(childQueue.name, 1))).toBe(0)
      expect(await Effect.runPromise(valid.recoverExpired(childQueue.name, 1))).toBe(0)
      expect(await state(root.id)).toMatchObject({
        phase: "WaitingChildren",
        outcomes: [null, null]
      })
    })

    test.each(["allSettled", "allSucceeded"] as const)(
      "mixed quarantines unreadable linked policy and seals the last edge for %s",
      async (joinPolicy) => {
        const root = await start(joinPolicy, 2, true)
        await Effect.runPromise((await root.make()).write)
        const [bad, healthy] = (
          await pool.query(
            `SELECT child_job_id AS id FROM ${tables.members} WHERE parent_job_id=$1 ORDER BY ordinal`,
            [root.id]
          )
        ).rows
        await pool.query(
          `UPDATE ${tables.jobs} SET policy='{}',available_at=1 WHERE id=$1`,
          [bad.id]
        )

        const leased = await claimOne(childQueue.name, child.name)
        expect(leased.ownership.jobId).toBe(healthy.id)
        expect(await state(root.id)).toMatchObject({
          state: "WaitingChildren",
          phase: "WaitingChildren",
          outcomes: ["Isolated", null]
        })
        expect(
          (
            await pool.query(
              `SELECT j.state,j.lease_token,j.attempts_made,m.outcome,m.result_payload,m.finalization_receipt
           FROM ${tables.jobs} j JOIN ${tables.members} m ON m.child_job_id=j.id WHERE j.id=$1`,
              [bad.id]
            )
          ).rows
        ).toEqual([
          {
            state: "Isolated",
            lease_token: null,
            attempts_made: "0",
            outcome: "Isolated",
            result_payload: null,
            finalization_receipt: null
          }
        ])

        await Effect.runPromise(
          indexed!.finalize(
            input(
              leased,
              Lifecycle.JobFinalizations.Dead({
                code: codes.rejected
              })
            )
          )
        )
        if (joinPolicy === "allSettled") {
          expect(await state(root.id)).toMatchObject({
            state: "Pending",
            phase: "Collect",
            outcomes: ["Isolated", "Dead"]
          })
          const storage = indexed!
          const collected: Array<string> = []
          const worker = await Effect.runPromise(
            makeWithHandlers(
              storage,
              {
                catalog: [rootRoute],
                operationResponseBudgetMillis: 100,
                claimOwnsResponseBudget: true
              },
              {
                immutable: true,
                find: (catalog): FlowHandler => ({
                  catalog,
                  fanOut: () => Effect.die("unexpected repeat fan-out"),
                  collect: (_bytes, context) =>
                    Effect.sync(() => {
                      collected.push(context.jobId)
                    })
                })
              },
              {
                ...flows,
                finalizeResult: storage.finalize,
                reconcileResult: storage.reconcileFinalization
              }
            )
          )
          expect(
            await Effect.runPromise(
              drainWithOptions({
                queue: parentQueue,
                localConcurrency: 1,
                claimLimitPerRun: 1,
                recoveryLimitPerRun: 1
              }).pipe(Effect.provideService(JobWorker, worker))
            )
          ).toMatchObject({ claimed: 1 })
          expect(collected).toEqual([root.id])
          expect(await state(root.id)).toMatchObject({
            state: "Completed",
            phase: "Collect",
            outcomes: ["Isolated", "Dead"]
          })
        } else {
          expect(await state(root.id)).toMatchObject({
            state: "Dead",
            phase: "JoinFailed",
            outcomes: ["Isolated", "Dead"]
          })
          expect(await claim(parentQueue.name, parent.name)).toMatchObject({
            _tag: "Empty"
          })
        }
      }
    )

    test.each(["allSettled", "allSucceeded"] as const)(
      "mixed last-child quarantine rolls back on settlement failure and rejects an inconsistent edge for %s",
      async (joinPolicy) => {
        const root = await start(joinPolicy, 1)
        await Effect.runPromise((await root.make()).write)
        const [edge] = (
          await pool.query(`SELECT child_job_id AS id FROM ${tables.members}`)
        ).rows
        await pool.query(`UPDATE ${tables.jobs} SET policy='{}' WHERE id=$1`, [edge.id])
        const readChild = async () =>
          (
            await pool.query(
              `SELECT state,lease_token,lifecycle_version FROM ${tables.jobs} WHERE id=$1`,
              [edge.id]
            )
          ).rows[0]
        const before = await readChild()
        const waiting = await state(root.id)

        await pool.query(
          `UPDATE ${tables.members} SET child_key='wrong' WHERE child_job_id=$1`,
          [edge.id]
        )
        await expect(claim(childQueue.name, child.name)).rejects.toMatchObject({
          _tag: "JobStoreProtocolError",
          reason: "invalid-artifact"
        })
        expect(await readChild()).toEqual(before)
        expect(await state(root.id)).toEqual(waiting)
        await pool.query(
          `UPDATE ${tables.members} SET child_key='0' WHERE child_job_id=$1`,
          [edge.id]
        )

        await pool.query(`ALTER TABLE ${tables.members} ADD CONSTRAINT fixture_reject_isolated
        CHECK (outcome IS DISTINCT FROM 'Isolated')`)
        await expect(claim(childQueue.name, child.name)).rejects.toMatchObject({
          _tag: "PostgreSqlFailure",
          commitKnowledge: "NotCommitted"
        })
        expect(await readChild()).toEqual(before)
        expect(await state(root.id)).toEqual(waiting)

        await pool.query(
          `ALTER TABLE ${tables.members} DROP CONSTRAINT fixture_reject_isolated`
        )
        expect(await claim(childQueue.name, child.name)).toMatchObject({ _tag: "Empty" })
        expect(await readChild()).toMatchObject({ state: "Isolated", lease_token: null })
        expect(await state(root.id)).toMatchObject(
          joinPolicy === "allSettled"
            ? { state: "Pending", phase: "Collect", outcomes: ["Isolated"] }
            : { state: "Dead", phase: "JoinFailed", outcomes: ["Isolated"] }
        )
      }
    )

    test("mixed rechecks the linked quarantine cause after releasing the claim lock", async () => {
      const root = await start("allSettled", 1)
      await Effect.runPromise((await root.make()).write)
      const [childRow] = (
        await pool.query(
          `SELECT j.id,j.policy FROM ${tables.jobs} j JOIN ${tables.members} m ON m.child_job_id=j.id`
        )
      ).rows
      await pool.query(`UPDATE ${tables.jobs} SET policy='{}' WHERE id=$1`, [childRow.id])
      let repaired = false
      const repairing: typeof application = {
        ...application,
        ownedTransaction: (body) =>
          application.ownedTransaction((query) =>
            body({
              query: (sql, params) =>
                query.query(sql, params).pipe(
                  Effect.tap(() =>
                    Effect.promise(async () => {
                      if (!repaired && sql.startsWith("SELECT parent_job_id FROM")) {
                        // NOWAIT also detects a child lock leaking from the first transaction.
                        const repair = await pool.connect()
                        try {
                          await repair.query("BEGIN")
                          await repair.query(
                            `SELECT id FROM ${tables.jobs} WHERE id=$1 FOR UPDATE NOWAIT`,
                            [childRow.id]
                          )
                          await repair.query(
                            `UPDATE ${tables.jobs} SET policy=$2 WHERE id=$1`,
                            [childRow.id, childRow.policy]
                          )
                          await repair.query("COMMIT")
                          repaired = true
                        } finally {
                          await repair.query("ROLLBACK")
                          repair.release()
                        }
                      }
                    })
                  )
                )
            })
          )
      }
      const storage = makeMixedStore(
        repairing,
        tables.jobs,
        tables.payloads,
        250,
        flows,
        makeMixedRouting(tables, [childRoute])
      )
      await expect(
        Effect.runPromise(
          storage.claim({
            queue: childQueue.name,
            supportedCatalog: [childRoute.catalog],
            leaseToken: randomUUID()
          })
        )
      ).rejects.toMatchObject({ _tag: "ClaimContended" })
      expect(repaired).toBe(true)
      expect(await state(root.id)).toMatchObject({
        state: "WaitingChildren",
        outcomes: [null]
      })
      expect((await claimOne(childQueue.name, child.name)).ownership.jobId).toBe(
        childRow.id
      )
    })

    test("mixed claim retries after exhausting its attempt limit on confirmed quarantines", async () => {
      const enqueue = await Effect.runPromise(
        Producer.make("report.quarantine").pipe(
          Producer.withSlot("render", child, { queue: childQueue })
        )
      )
      const ready = await Effect.runPromise(
        Effect.forEach(
          Array.from({ length: mixedClaimAttempts + 1 }, (_, index) => index),
          (index) =>
            production.withTransaction(undefined, (tx) =>
              enqueue.enqueueInTransaction(tx, {
                slot: "render",
                operationId: String(index),
                payload: "standalone",
                availableAt: DateTime.makeUnsafe(index + 1)
              })
            )
        )
      )
      const badIds = ready.slice(0, mixedClaimAttempts).map((job) => job.jobId)
      await pool.query(`UPDATE ${tables.jobs} SET policy='{}' WHERE id=ANY($1::text[])`, [
        badIds
      ])
      const storage = makeMixedStore(
        application,
        tables.jobs,
        tables.payloads,
        2_000,
        flows,
        makeMixedRouting(tables, [standaloneRoute])
      )
      const claimReady = () =>
        Effect.runPromise(
          storage.claim({
            queue: childQueue.name,
            supportedCatalog: [standaloneRoute.catalog],
            leaseToken: randomUUID()
          })
        )
      await expect(claimReady()).rejects.toMatchObject({ _tag: "ClaimContended" })
      const isolated = await pool.query(
        `SELECT id FROM ${tables.jobs} WHERE state='Isolated' AND lease_token IS NULL`
      )
      expect(new Set(isolated.rows.map((row) => row.id))).toEqual(new Set(badIds))
      expect(await claimReady()).toMatchObject({
        _tag: "Claimed",
        claim: { ownership: { jobId: ready.at(-1)?.jobId } }
      })
    })

    test("mixed timeout before standalone quarantine never reconciles a lease", async () => {
      const standalone = await Effect.runPromise(
        production.withTransaction(undefined, (tx) =>
          producer.enqueueInTransaction(tx, request(randomUUID()))
        )
      )
      await pool.query(`UPDATE ${tables.jobs} SET policy='{}' WHERE id=$1`, [
        standalone.jobId
      ])
      const catalog = rootRoute.catalog
      const routes = makeMixedRouting(tables, [{ _tag: "Standalone", catalog }])
      const claimRequest = {
        queue: catalog.queue,
        supportedCatalog: [catalog],
        leaseToken: randomUUID()
      }
      await Effect.runPromise(
        Effect.gen(function* () {
          const entered = yield* Deferred.make<void>()
          let writes = 0
          let reconciliations = 0
          const delayed: typeof application = {
            ...application,
            ownedTransaction: (body) =>
              application.ownedTransaction((query) =>
                body({
                  query: (sql, params) =>
                    Effect.suspend(() => {
                      if (sql.startsWith("SELECT parent_job_id FROM")) {
                        return Deferred.succeed(entered, undefined).pipe(
                          Effect.andThen(Effect.never)
                        )
                      }
                      if (sql.startsWith("UPDATE ")) {
                        writes++
                      }
                      if (sql.includes("WHERE j.lease_token=$1")) {
                        reconciliations++
                      }
                      return query.query(sql, params)
                    })
                })
              )
          }
          const storage = makeMixedStore(
            delayed,
            tables.jobs,
            tables.payloads,
            100,
            flows,
            routes
          )
          const worker = yield* makeWithHandlers(
            storage,
            {
              catalog: [{ catalog }],
              operationResponseBudgetMillis: 100,
              claimOwnsResponseBudget: true
            },
            {
              immutable: true,
              find: () => ({
                catalog,
                execute: () => expect.unreachable("quarantined job dispatched")
              })
            }
          )
          const running = yield* Effect.forkChild(
            drainWithOptions(
              {
                queue: parentQueue,
                localConcurrency: 1,
                claimLimitPerRun: 1,
                recoveryLimitPerRun: 1
              },
              { recover: false }
            ).pipe(Effect.provideService(JobWorker, worker))
          )
          yield* Deferred.await(entered)
          yield* TestClock.adjust(100)
          expect(yield* Fiber.join(running)).toMatchObject({
            _tag: "Backoff",
            phase: "claim",
            claimed: 0
          })
          expect({ writes, reconciliations }).toEqual({ writes: 0, reconciliations: 0 })
        }).pipe(Effect.provide(TestClock.layer()))
      )
      expect(
        (
          await pool.query(`SELECT state,lease_token FROM ${tables.jobs} WHERE id=$1`, [
            standalone.jobId
          ])
        ).rows
      ).toEqual([{ state: "Pending", lease_token: null }])
      const lostAck = Adapter.make(App.source(pool), () => "after-durable")
      const storage = makeMixedStore(
        lostAck,
        tables.jobs,
        tables.payloads,
        100,
        flows,
        routes
      )
      expect(await Effect.runPromise(storage.claim(claimRequest))).toMatchObject({
        _tag: "Unknown"
      })
      expect(
        (
          await pool.query(`SELECT state,lease_token FROM ${tables.jobs} WHERE id=$1`, [
            standalone.jobId
          ])
        ).rows
      ).toEqual([{ state: "Isolated", lease_token: null }])
    })

    test("mixed locks only the winner across overlapping root and standalone catalogs", async () => {
      const root = await enqueueRoot("allSettled")
      const ordinary = await Effect.runPromise(
        production.withTransaction(undefined, (tx) =>
          producer.enqueueInTransaction(tx, {
            ...request(randomUUID()),
            availableAt: DateTime.makeUnsafe(1)
          })
        )
      )
      const ordinaryRoute = {
        _tag: "Standalone",
        catalog: rootRoute.catalog
      } satisfies MixedRoute
      const routing = makeMixedRouting(tables, [rootRoute, ordinaryRoute])
      await Effect.runPromise(
        Effect.gen(function* () {
          const winnerLocked = yield* Deferred.make<void>()
          const finish = yield* Deferred.make<void>()
          const observed: typeof application = {
            ...application,
            ownedTransaction: (body) =>
              application.ownedTransaction((query) =>
                body({
                  query: (sql, params) =>
                    query
                      .query(sql, params)
                      .pipe(
                        Effect.tap((rows) =>
                          sql.includes("FOR UPDATE OF j SKIP LOCKED") &&
                          rows[0]?.id === ordinary.jobId
                            ? Deferred.succeed(winnerLocked, undefined).pipe(
                                Effect.andThen(Deferred.await(finish))
                              )
                            : Effect.void
                        )
                      )
                })
              )
          }
          const claiming = makeMixedStore(
            observed,
            tables.jobs,
            tables.payloads,
            100,
            flows,
            routing
          )
          const request = {
            queue: parentQueue.name,
            supportedCatalog: [rootRoute.catalog],
            leaseToken: randomUUID()
          }
          const running = yield* Effect.forkChild(claiming.claim(request))
          yield* Deferred.await(winnerLocked).pipe(Effect.timeout("3 seconds"))
          const free = yield* Effect.promise(() =>
            pool.query(
              `SELECT id FROM ${tables.jobs}
          WHERE id=ANY($1::text[]) FOR UPDATE SKIP LOCKED`,
              [[root, ordinary.jobId]]
            )
          )
          expect(free.rows).toEqual([{ id: root }])
          yield* Deferred.succeed(finish, undefined)
          const claimed = yield* Fiber.join(running)
          expect(claimed._tag === "Claimed" && claimedRoute(claimed.claim)).toEqual(
            ordinaryRoute
          )
        }).pipe(Effect.provide(TestClock.layer()))
      )
    })

    test("mixed uses one response budget across attempts and reconciles only a possible write", async () => {
      const root = await enqueueRoot("allSettled")
      const routes = makeMixedRouting(tables, [rootRoute])
      const claimRequest = {
        queue: parentQueue.name,
        supportedCatalog: [rootRoute.catalog],
        leaseToken: randomUUID()
      }
      const blocker = await pool.connect()
      try {
        await blocker.query("BEGIN")
        await blocker.query(`SELECT id FROM ${tables.jobs} WHERE id=$1 FOR UPDATE`, [
          root
        ])
        await Effect.runPromise(
          Effect.gen(function* () {
            const first = yield* Deferred.make<void>()
            const resume = yield* Deferred.make<void>()
            const second = yield* Deferred.make<void>()
            let previews = 0
            const delayed: typeof application = {
              ...application,
              ownedTransaction: (body) =>
                application.ownedTransaction((query) =>
                  body({
                    query: (sql, params) =>
                      Effect.suspend(() => {
                        const read = query.query(sql, params)
                        if (!sql.includes("SELECT head.* FROM cutoff")) {
                          return read
                        }
                        previews++
                        return previews === 1
                          ? read.pipe(
                              Effect.tap(() =>
                                Deferred.succeed(first, undefined).pipe(
                                  Effect.andThen(Deferred.await(resume))
                                )
                              )
                            )
                          : Deferred.succeed(second, undefined).pipe(
                              Effect.andThen(Effect.never)
                            )
                      })
                  })
                )
            }
            const storage = makeMixedStore(
              delayed,
              tables.jobs,
              tables.payloads,
              100,
              flows,
              routes
            )
            const running = yield* Effect.forkChild(
              Effect.result(storage.claim(claimRequest))
            )
            yield* Deferred.await(first)
            yield* TestClock.adjust(60)
            yield* Deferred.succeed(resume, undefined)
            yield* Deferred.await(second)
            yield* TestClock.adjust(40)
            expect(yield* Fiber.join(running)).toMatchObject({
              _tag: "Failure",
              failure: { _tag: "ClaimContended" }
            })
            expect(previews).toBe(2)
          }).pipe(Effect.provide(TestClock.layer()))
        )
        expect(await state(root)).toMatchObject({
          state: "Pending",
          lease_token: null,
          version: 0
        })
      } finally {
        await blocker.query("ROLLBACK")
        blocker.release()
      }

      await Effect.runPromise(
        Effect.gen(function* () {
          const committed = yield* Deferred.make<void>()
          const delayedAck: typeof application = {
            ...application,
            ownedTransaction: (body) =>
              application
                .ownedTransaction(body)
                .pipe(
                  Effect.tap(() =>
                    Deferred.succeed(committed, undefined).pipe(
                      Effect.andThen(Effect.never)
                    )
                  )
                )
          }
          const storage = makeMixedStore(
            delayedAck,
            tables.jobs,
            tables.payloads,
            100,
            flows,
            routes
          )
          const running = yield* Effect.forkChild(storage.claim(claimRequest))
          yield* Deferred.await(committed)
          yield* TestClock.adjust(100)
          expect(yield* Fiber.join(running)).toMatchObject({ _tag: "Unknown" })
          const fresh = makeMixedStore(
            application,
            tables.jobs,
            tables.payloads,
            100,
            flows,
            routes
          )
          const reconciled = yield* fresh.reconcileClaim(claimRequest.leaseToken)
          expect(reconciled).toMatchObject({
            _tag: "Owned",
            claim: { ownership: { jobId: root, leaseToken: claimRequest.leaseToken } }
          })
          expect(reconciled._tag === "Owned" && claimedRoute(reconciled.claim)).toEqual(
            rootRoute
          )
        }).pipe(Effect.provide(TestClock.layer()))
      )
    })

    test.each(["fresh", "insufficient", "failed", "timeout", "lost-ack"] as const)(
      "mixed native claim observations preserve lease evidence when %s",
      async (mode) => {
        const budget = 250
        const leasePolicy = await Effect.runPromise(
          Policy.make({
            attemptTimeout: Duration.seconds(30),
            leaseDuration: Duration.millis(30_280)
          })
        )
        const root = await Effect.runPromise(
          production.withTransaction(binding("allSettled"), (tx) =>
            producer.enqueueInTransaction(tx, {
              ...request(randomUUID()),
              ...(mode === "insufficient" ? { policy: leasePolicy } : {})
            })
          )
        )
        const claimRequest = {
          queue: parentQueue.name,
          supportedCatalog: [rootRoute.catalog],
          leaseToken: randomUUID()
        }
        const password = pool.options.password
        if (typeof password !== "string") {
          throw new Error("expected a disposable PostgreSQL fixture password")
        }
        await Effect.runPromise(
          Effect.gen(function* () {
            const client = yield* Pg.PgClient
            const native = MixedNative.make({
              client,
              operationTimeout: Duration.seconds(2)
            })
            const entered = yield* Deferred.make<void>()
            let transactions = 0
            let clockReads = 0
            const tokenReads: Array<unknown> = []
            const readClaimObservation: typeof native.readClaimObservation = (
              text,
              params
            ) =>
              Effect.gen(function* () {
                if (text !== dbTimeSql) {
                  expect(text).toContain("WHERE j.lease_token=$1")
                  expect(params).toHaveLength(1)
                  tokenReads.push(params?.[0])
                  return yield* native.readClaimObservation(text, params)
                }
                clockReads++
                const [observed] = (yield* Effect.promise(() =>
                  pool.query(
                    `SELECT state,lease_token,lease_expires_at::float8 AS expiry FROM ${tables.jobs} WHERE id=$1`,
                    [root.jobId]
                  )
                )).rows
                // This is a separate connection: provisional writes cannot pass the check.
                expect(observed).toMatchObject({
                  state: "Active",
                  lease_token: claimRequest.leaseToken
                })
                if (mode === "insufficient") {
                  const belowReserveAt =
                    observed.expiry - leasePolicy.attemptTimeoutMillis - budget + 1
                  yield* Effect.promise(() =>
                    pool.query(
                      "SELECT pg_sleep(GREATEST(0, ($1::float8 - floor(extract(epoch FROM clock_timestamp()) * 1000)) / 1000.0))",
                      [belowReserveAt]
                    )
                  )
                }
                if (mode === "failed") {
                  return yield* new PostgreSqlFailure({ commitKnowledge: "NotCommitted" })
                }
                if (mode === "timeout") {
                  yield* Deferred.succeed(entered, undefined)
                  return yield* Effect.never
                }
                return yield* native.readClaimObservation(text, params)
              })
            const storage = makeMixedStore(
              {
                ...native,
                readClaimObservation,
                ownedTransaction: (body) =>
                  Effect.gen(function* () {
                    transactions++
                    const committed = yield* native.ownedTransaction(body)
                    if (mode === "lost-ack") {
                      return yield* new PostgreSqlFailure({ commitKnowledge: "Unknown" })
                    }
                    return committed
                  })
              },
              tables.jobs,
              tables.payloads,
              budget,
              Flow.make(native, mapping, budget, "mixed"),
              makeMixedRouting(tables, [rootRoute])
            )
            const running = yield* Effect.forkChild(storage.claim(claimRequest))
            if (mode === "timeout") {
              yield* Deferred.await(entered)
              yield* TestClock.adjust(budget)
            }
            const result = yield* Fiber.join(running)
            expect(clockReads).toBe(mode === "lost-ack" ? 0 : 1)
            expect(transactions).toBe(1)
            if (mode === "fresh") {
              expect(result).toMatchObject({
                _tag: "Claimed",
                claim: {
                  ownership: {
                    jobId: root.jobId,
                    leaseToken: claimRequest.leaseToken
                  }
                }
              })
              const ambient = yield* client.withTransaction(
                Effect.result(storage.reconcileClaim(claimRequest.leaseToken))
              )
              expect(ambient).toMatchObject({
                _tag: "Failure",
                failure: { _tag: "PostgreSqlInvalidHandle", reason: "active-transaction" }
              })
              const missing = randomUUID()
              expect(yield* storage.reconcileClaim(missing)).toMatchObject({
                _tag: "NotOwned"
              })
              expect(tokenReads).toEqual([claimRequest.leaseToken, missing])
              const unsupported = makeMixedStore(
                native,
                tables.jobs,
                tables.payloads,
                budget,
                Flow.make(native, mapping, budget, "mixed"),
                makeMixedRouting(tables, [
                  { _tag: "Standalone", catalog: rootRoute.catalog }
                ])
              )
              expect(
                yield* Effect.result(unsupported.reconcileClaim(claimRequest.leaseToken))
              ).toMatchObject({
                _tag: "Failure",
                failure: { _tag: "JobStoreProtocolError", reason: "invalid-artifact" }
              })
            } else {
              expect(result).toMatchObject({ _tag: "Unknown" })
            }
            const reconciled = yield* storage.reconcileClaim(claimRequest.leaseToken)
            expect(reconciled).toMatchObject(
              mode === "insufficient"
                ? {
                    _tag: "InsufficientLease",
                    ownership: { jobId: root.jobId, leaseToken: claimRequest.leaseToken }
                  }
                : {
                    _tag: "Owned",
                    claim: {
                      ownership: {
                        jobId: root.jobId,
                        leaseToken: claimRequest.leaseToken
                      }
                    }
                  }
            )
            expect(transactions).toBe(1)
            expect(tokenReads.at(-1)).toBe(claimRequest.leaseToken)
            expect(tokenReads).toHaveLength(mode === "fresh" ? 3 : 1)
            if (reconciled._tag === "Owned") {
              expect(claimedRoute(reconciled.claim)).toEqual(rootRoute)
            }
          }).pipe(
            Effect.provide(
              Layer.merge(
                Pg.layer({
                  host: pool.options.host,
                  port: pool.options.port,
                  username: pool.options.user,
                  database: pool.options.database,
                  password: Redacted.make(password),
                  maxConnections: 2,
                  connectTimeout: "2 seconds",
                  startupParameters: { statement_timeout: "2000" }
                }),
                TestClock.layer()
              )
            )
          )
        )
      }
    )

    test.each([
      {
        check: "route-column",
        ddl: `ALTER TABLE ${tables.jobs} ALTER COLUMN mixed_route_key DROP NOT NULL`
      },
      {
        check: "route-constraint",
        ddl: `ALTER TABLE ${tables.jobs} DROP CONSTRAINT "${Tables.indexPrefix(mapping)}_mix_route"`
      },
      {
        check: "route-trigger",
        ddl: `ALTER TABLE ${tables.jobs} DISABLE TRIGGER mixed_route_immutable`
      },
      {
        check: "route-trigger",
        ddl: `CREATE OR REPLACE FUNCTION ${MixedSchema.routeGuard(mapping)}() RETURNS trigger LANGUAGE plpgsql
        AS $$ BEGIN RETURN NEW; END $$`
      },
      {
        check: "due-index",
        ddl: `DROP INDEX "${mapping.schema}"."${Tables.indexPrefix(mapping)}_mix_due";
        CREATE INDEX "${Tables.indexPrefix(mapping)}_mix_due"
        ON ${tables.jobs} (queue,mixed_route_key,available_at,id) WHERE state='Pending'`
      },
      {
        check: "expiry-index",
        ddl: `DROP INDEX "${mapping.schema}"."${Tables.indexPrefix(mapping)}_mix_exp";
        CREATE INDEX "${Tables.indexPrefix(mapping)}_mix_exp"
        ON ${tables.jobs} (queue,mixed_route_key,lease_expires_at DESC,id) WHERE state='Active'`
      }
    ] as const)("mixed startup rejects incompatible $check", async (fixture) => {
      const root = await enqueueRoot("allSettled")
      const before = await state(root)
      await pool.query(fixture.ddl)
      await expect(
        Effect.runPromise(
          MixedWorker.make(application, {
            mapping,
            roles: { runtimeRole: "not_reached" },
            operationResponseBudgetMillis: 250,
            queues: [{ queue: parentQueue }],
            entries: [
              {
                route: rootRoute,
                handler: {
                  catalog: rootRoute.catalog,
                  fanOut: () => Effect.succeed([]),
                  collect: () => Effect.void
                }
              }
            ]
          })
        )
      ).rejects.toMatchObject({ _tag: "MixedReadinessError", check: fixture.check })
      expect(await state(root)).toEqual(before)
    })

    test("mixed mapping is rejected by the flow-only public runtime", async () => {
      await expect(makePublic()).rejects.toMatchObject({
        _tag: "PostgreSqlFailure",
        readiness: { check: "flow" }
      })
    })

    test("mixed mapping fences a connected legacy worker; readiness alone does not", async () => {
      const suffix = randomBytes(6).toString("hex")
      const legacyMapping = Tables.tables({ ...mapping, schema: `flow_legacy_${suffix}` })
      const legacyTables = FlowSchema.relations(legacyMapping)
      const legacyRole = `flow_old_${suffix}`
      const modernRole = `flow_new_${suffix}`
      const createdRoles: Array<string> = []
      const runtimePools: Array<Pool> = []
      const connect = async (role: string, schema: string) => {
        const password = randomBytes(24).toString("hex")
        await pool.query(`CREATE ROLE ${role} LOGIN PASSWORD '${password}'
          NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS`)
        createdRoles.push(role)
        await pool.query(`GRANT USAGE ON SCHEMA "${schema}" TO ${role};
          GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA "${schema}" TO ${role}`)
        const runtimePool = new Pool({
          ...pool.options,
          user: role,
          password,
          max: 1,
          idleTimeoutMillis: 0
        })
        runtimePools.push(runtimePool)
        return runtimePool
      }
      await pool.query(`CREATE SCHEMA "${legacyMapping.schema}"`)
      try {
        await pool.query(Tables.migration(legacyMapping))
        const legacyPool = await connect(legacyRole, legacyMapping.schema)
        const modernPool = await connect(modernRole, mapping.schema)
        const legacySource = App.source(legacyPool)
        const legacyAdapter = Adapter.make(legacySource)
        const modernAdapter = Adapter.make(App.source(modernPool))
        const pid = async () =>
          (await legacyPool.query("SELECT pg_backend_pid() AS pid")).rows[0].pid
        const originalPid = await pid()
        const budget = { operationResponseBudget: Duration.millis(250) }
        const ordinary = (options: Tables.Tables) =>
          Effect.runPromise(
            PostgreSqlJobs.make({ ...options, ...budget }).pipe(
              Effect.provideService(PostgreSqlApplication, legacyAdapter)
            )
          )
        const flowRuntime = (options: Tables.Tables, adapter: Adapter.FixtureAdapter) =>
          Effect.runPromise(
            PostgreSqlFlow.make({ ...options, ...budget }).pipe(
              Effect.provideService(PostgreSqlApplication, adapter)
            )
          )
        const catalog = {
          queue: parentQueue.name,
          name: parent.name,
          version: parent.version
        }
        const received: Array<string> = []
        const legacyDrain = async (jobs: PostgreSqlJobs.Service) => {
          const worker = await Effect.runPromise(
            makeWithHandlers(
              jobs.store,
              { catalog: [{ catalog }], operationResponseBudgetMillis: 250 },
              {
                immutable: true,
                find: () => ({
                  catalog,
                  execute: (bytes) =>
                    decodeJobPayload(parent.payload, bytes).pipe(
                      Effect.flatMap((payload) =>
                        Effect.sync(() => {
                          received.push(payload)
                        })
                      )
                    )
                })
              }
            )
          )
          return () =>
            Effect.runPromise(
              drainWithOptions({
                queue: parentQueue,
                localConcurrency: 1,
                recoveryLimitPerRun: 1,
                claimLimitPerRun: 1
              }).pipe(Effect.provideService(JobWorker, worker))
            )
        }
        const legacy = await ordinary(legacyMapping)
        await Effect.runPromise(legacy.ready)
        const drainLegacy = await legacyDrain(legacy)
        await Effect.runPromise(
          legacy.withTransaction((tx) =>
            producer.enqueueInTransaction(tx, {
              slot: "build",
              operationId: "before-migration",
              payload: "standalone"
            })
          )
        )
        expect(await drainLegacy()).toMatchObject({ claimed: 1 })
        expect(received).toEqual(["standalone"])

        const definition = await Effect.runPromise(
          JobFlow.make({
            name: parent.name,
            payload: parent.payload,
            children: {}
          })
        )
        const enqueue = (
          flow: Awaited<ReturnType<typeof flowRuntime>>,
          payload: string
        ) =>
          Effect.runPromise(
            flow.withTransaction(definition, (insert) =>
              insert({
                operation: "report.fence",
                operationId: payload,
                queue: parentQueue,
                payload
              })
            )
          )
        // Negative control: ordinary grants survived the in-place schema change.
        await pool.query(PostgreSqlFlow.migration(legacyMapping))
        const unfenced = await enqueue(
          await flowRuntime(legacyMapping, application),
          "unfenced"
        )
        expect(await drainLegacy()).toMatchObject({ claimed: 1 })
        expect(legacySource.counters.pids.at(-1)).toBe(originalPid)
        expect(received).toEqual(["standalone", "unfenced"])
        expect(
          (
            await pool.query(
              `SELECT j.state,r.phase FROM ${legacyTables.jobs} j
          JOIN ${legacyTables.roots} r ON r.parent_job_id=j.id WHERE j.id=$1`,
              [unfenced.jobId]
            )
          ).rows
        ).toEqual([{ state: "Completed", phase: "FanOut" }])

        const modern = FlowProducer.make(modernAdapter, mapping, 250, "mixed")
        const isolated = await Effect.runPromise(
          modern.withTransaction(binding("allSettled"), (tx) =>
            insertPreparing(
              tx,
              prepareRoot(definition, {
                operation: "report.fence",
                operationId: "isolated",
                queue: parentQueue,
                payload: "isolated"
              })
            )
          )
        )
        // Check the raw SQLSTATE on the already connected backend. Pool.query
        // and the transaction adapter discard errored clients on release.
        const connected = await legacyPool.connect()
        try {
          expect(
            (await connected.query("SELECT pg_backend_pid() AS pid")).rows[0].pid
          ).toBe(originalPid)
          await expect(
            connected.query(`UPDATE ${tables.jobs} SET available_at=1 WHERE id=$1`, [
              isolated.jobId
            ])
          ).rejects.toMatchObject({ code: "42501" })
        } finally {
          connected.release()
        }
        const wrongMapping = await legacyDrain(await ordinary(mapping))
        expect(await wrongMapping()).toMatchObject({ _tag: "Backoff", claimed: 0 })
        expect(legacySource.counters.pids.at(-1)).toBe(originalPid)
        await expect(Effect.runPromise(legacy.ready)).rejects.toMatchObject({
          readiness: { check: "operator-lineage-and-state" }
        })
        expect(received).toEqual(["standalone", "unfenced"])
        expect(await state(isolated.jobId)).toMatchObject({
          state: "Pending",
          phase: "FanOut",
          attempts: 0,
          lease_token: null
        })

        const handlers = await Effect.runPromise(
          JobFlow.handlers(definition, parentQueue, {
            fanOut: () => Effect.succeed([]),
            children: {},
            collect: () => Effect.void
          })
        )
        const handler = installedHandlers(handlers)?.handlers[0]
        if (handler === undefined) {
          throw new Error("expected a root handler")
        }
        const options = {
          mapping,
          roles: { runtimeRole: modernRole, legacyRoles: [legacyRole] },
          operationResponseBudgetMillis: 250,
          queues: [{ queue: parentQueue }],
          entries: [{ route: rootRoute, handler }]
        }
        const boot = (adapter = modernAdapter, layout = mapping) =>
          Effect.runPromise(MixedWorker.make(adapter, { ...options, mapping: layout }))
        await expect(boot(modernAdapter, legacyMapping)).rejects.toMatchObject({
          _tag: "MixedReadinessError",
          check: "route-column"
        })
        await expect(boot(legacyAdapter)).rejects.toMatchObject({
          _tag: "MixedReadinessError",
          check: "runtime-role"
        })
        await expect(boot(application)).rejects.toMatchObject({
          _tag: "MixedReadinessError",
          check: "runtime-role"
        })
        await pool.query(`REVOKE UPDATE ON ${tables.members} FROM ${modernRole}`)
        await expect(boot()).rejects.toMatchObject({
          _tag: "MixedReadinessError",
          check: "runtime-role"
        })
        await pool.query(`GRANT UPDATE ON ${tables.members} TO ${modernRole}`)
        await pool.query(`GRANT TRUNCATE ON ${tables.jobs} TO ${modernRole}`)
        await expect(boot()).rejects.toMatchObject({
          _tag: "MixedReadinessError",
          check: "runtime-role"
        })
        await pool.query(`REVOKE TRUNCATE ON ${tables.jobs} FROM ${modernRole}`)
        await pool.query(
          `GRANT SET ON PARAMETER session_replication_role TO ${modernRole}`
        )
        await expect(boot()).rejects.toMatchObject({
          _tag: "MixedReadinessError",
          check: "runtime-role"
        })
        await pool.query(
          `REVOKE SET ON PARAMETER session_replication_role FROM ${modernRole}`
        )

        await pool.query(`GRANT UPDATE (state) ON ${tables.jobs} TO ${legacyRole}`)
        await expect(boot()).rejects.toMatchObject({
          _tag: "MixedReadinessError",
          check: "legacy-role"
        })
        await pool.query(`REVOKE UPDATE (state) ON ${tables.jobs} FROM ${legacyRole}`)
        await pool.query(`GRANT ${modernRole} TO ${legacyRole} WITH SET TRUE`)
        await expect(boot()).rejects.toMatchObject({
          _tag: "MixedReadinessError",
          check: "legacy-role"
        })
        await pool.query(`REVOKE ${modernRole} FROM ${legacyRole}`)
        expect(await state(isolated.jobId)).toMatchObject({
          state: "Pending",
          phase: "FanOut",
          attempts: 0,
          lease_token: null
        })
        const password = modernPool.options.password
        if (typeof password !== "string") {
          throw new Error("expected a disposable PostgreSQL fixture password")
        }
        expect(
          await Effect.runPromise(
            Effect.gen(function* () {
              const client = yield* Pg.PgClient
              const worker = yield* MixedWorker.make(
                MixedNative.make({ client, operationTimeout: Duration.seconds(2) }),
                options
              )
              return yield* drainWithOptions({
                queue: parentQueue,
                localConcurrency: 1,
                claimLimitPerRun: 2,
                recoveryLimitPerRun: 1
              }).pipe(Effect.provideService(JobWorker, worker))
            }).pipe(
              Effect.provide(
                Pg.layer({
                  host: modernPool.options.host,
                  port: modernPool.options.port,
                  username: modernRole,
                  database: modernPool.options.database,
                  password: Redacted.make(password),
                  maxConnections: 1,
                  connectTimeout: "2 seconds",
                  startupParameters: { statement_timeout: "2000" }
                })
              )
            )
          )
        ).toMatchObject({ claimed: 2 })
        expect(await state(isolated.jobId)).toMatchObject({
          state: "Completed",
          phase: "Collect",
          attempts: 1
        })
      } finally {
        await Promise.all(runtimePools.map((runtimePool) => runtimePool.end()))
        await pool.query(`DROP SCHEMA "${legacyMapping.schema}" CASCADE`)
        for (const role of createdRoles) {
          await pool.query(`DROP OWNED BY ${role}`)
          await pool.query(`DROP ROLE ${role}`)
        }
      }
    }, 15_000)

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
      expect(await Effect.runPromise(store.finalize(body, encoded))).toEqual(
        FinalizationResult.Unknown()
      )
      expect(await Effect.runPromise(store.reconcileFinalization(body, encoded))).toEqual(
        FinalizationResult.Applied()
      )
      // Change each byte field independently so either missing comparison is detectable.
      for (const mismatch of [
        { ...encoded, payloadBytes: wrong.payloadBytes },
        { ...encoded, semanticProjectionBytes: wrong.semanticProjectionBytes }
      ]) {
        expect(
          await Effect.runPromise(store.reconcileFinalization(body, mismatch))
        ).toEqual(FinalizationResult.Unknown())
      }
      const { rows: saved } = await pool.query(
        `SELECT result_format, result_payload, result_projection FROM ${tables.members}
         WHERE child_job_id=$1`,
        [active.ownership.jobId]
      )
      expect(saved).toEqual([
        {
          result_format: encoded.formatVersion,
          result_payload: Buffer.from(encoded.payloadBytes),
          result_projection: Buffer.from(encoded.semanticProjectionBytes)
        }
      ])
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
      const { rows: members } = await pool.query<{ child_job_id: string }>(
        `SELECT child_job_id FROM ${tables.members} WHERE parent_job_id=$1 ORDER BY ordinal`,
        [root.id]
      )
      expect(members).toHaveLength(2)
      expect(members.map((member) => member.child_job_id).sort()).toEqual(
        [active.ownership.jobId, remaining.ownership.jobId].sort()
      )
      const completed = {
        _tag: "Completed",
        result: resultValue,
        childJobId: active.ownership.jobId
      }
      const failed = {
        _tag: "Failed",
        state: "Dead",
        failureCode: codes.rejected,
        childJobId: remaining.ownership.jobId
      }
      expect(first.entries).toEqual([
        {
          ...(members[0]!.child_job_id === completed.childJobId ? completed : failed),
          key: "0"
        }
      ])
      expect(next.entries).toEqual([
        {
          ...(members[1]!.child_job_id === completed.childJobId ? completed : failed),
          key: "1"
        }
      ])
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
      expect(one.ownership.jobId).not.toBe(two.ownership.jobId)
      const results = await Effect.runPromise(
        Effect.gen(function* () {
          const allOpen = yield* Deferred.make<void>()
          let opened = 0
          const overlapping: typeof application = {
            ...application,
            ownedTransaction: <A, E, R>(
              body: (query: TransactionQuery) => Effect.Effect<A, E, R>
            ) =>
              application.ownedTransaction((query) =>
                Effect.gen(function* () {
                  if (++opened === 3) {
                    yield* Deferred.succeed(allOpen, undefined)
                  }
                  yield* Deferred.await(allOpen).pipe(
                    Effect.timeout("2 seconds"),
                    Effect.orDie
                  )
                  return yield* body(query)
                })
              )
          }
          const settling = makeStore(
            overlapping,
            tables.jobs,
            tables.payloads,
            100,
            makeHistoryWriter(history, { mode: "all", ttlMillis: 60_000 }),
            flows
          )
          // Each command has begun a real owned transaction before any can lock the root.
          return yield* Effect.forEach(
            [one, two, one],
            (child) => settling.finalize(input(child)).pipe(Effect.result),
            { concurrency: "unbounded" }
          )
        })
      )
      const applied = Result.succeed(FinalizationResult.Applied())
      const lost = Result.fail(new JobOwnershipLost())
      expect(results[1]).toEqual(applied)
      expect([results[0], results[2]]).toEqual(expect.arrayContaining([applied, lost]))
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
      const log = await pool.query(
        `SELECT job_id,kind,state,ordinal::int,lifecycle_version::int FROM ${history}`
      )
      expect(log.rows).toHaveLength(2)
      expect(log.rows).toEqual(
        expect.arrayContaining(
          [one, two].map((owned) => ({
            job_id: owned.ownership.jobId,
            kind: "Finalization",
            state: "Completed",
            ordinal: 1,
            lifecycle_version: owned.snapshot.lifecycleVersion + 1
          }))
        )
      )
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

    test.each([
      { policy: "allSettled", responseLost: false },
      { policy: "allSettled", responseLost: true },
      { policy: "allSucceeded", responseLost: false },
      { policy: "allSucceeded", responseLost: true }
    ] as const)(
      "keeps retry nonterminal and seals $policy with response lost $responseLost",
      async (scenario) => {
        const { policy, responseLost } = scenario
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

        fault = responseLost ? "after-durable" : undefined
        const finish = input(two)
        const registry = new Map()
        const settled = await Effect.runPromise(
          store
            .finalize(finish)
            .pipe(Effect.provideService(Metric.MetricRegistry, registry))
        )
        expect(settled._tag).toBe(responseLost ? "Unknown" : "Applied")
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
          await Effect.runPromise(
            store
              .reconcileFinalization(finish)
              .pipe(Effect.provideService(Metric.MetricRegistry, registry))
          )
        ).toMatchObject({ _tag: "Applied" })
        const transitions = await Effect.runPromise(
          Metric.snapshot.pipe(Effect.provideService(Metric.MetricRegistry, registry))
        )
        const count = (state: "Completed" | "Dead") => {
          const metric = transitions.find(
            (entry) =>
              entry.id === "effect_jobs_transition_total" &&
              entry.attributes?.["jobs.state"] === state
          )
          return metric?.type === "Counter" ? metric.state.count : 0
        }
        expect(count("Completed")).toBe(responseLost ? 0 : 1)
        expect(count("Dead")).toBe(!responseLost && policy === "allSucceeded" ? 1 : 0)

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
