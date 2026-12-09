// The installed consumer uses the qualified PgClient version.
// @effect-diagnostics unstableApiUsage:off
import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import * as Pg from "@effect/sql-pg/PgClient"
import { Duration, Effect, Option, Redacted, Schema } from "effect"
import * as Job from "effect-jobs/Job"
import * as Api from "effect-jobs/JobApi"
import * as Flow from "effect-jobs/JobFlow"
import * as Group from "effect-jobs/JobGroup"
import * as Producer from "effect-jobs/JobProducer"
import * as Queue from "effect-jobs/JobQueue"
import * as Mixed from "effect-jobs/PostgreSqlMixed"
import * as Tables from "effect-jobs/PostgreSqlSchema"
import { Client } from "pg"

const port = Number(process.env.MIXED_PG_FIXTURE_PORT)
const database = process.env.MIXED_PG_FIXTURE_DB
const adminPassword = process.env.MIXED_PG_FIXTURE_PASSWORD
assert(port > 0 && database && adminPassword)
const runtimeRole = "mixed_consumer"
const runtimePassword = randomBytes(24).toString("hex")
const legacyRole = "mixed_consumer_legacy"
const mapping = Tables.tables({ schema: "packed_mixed" })
const { jobs } = Tables.relations(mapping)
const members = `"${mapping.schema}"."${Tables.indexPrefix(mapping)}_flow_members"`
const connection = {
  host: "127.0.0.1",
  port,
  database,
  maxConnections: 2,
  connectTimeout: "2 seconds",
  startupParameters: { statement_timeout: "2000" }
} as const

const admin = new Client({
  host: connection.host,
  port,
  database,
  user: "fixture",
  password: adminPassword,
  connectionTimeoutMillis: 2_000
})
await admin.connect()
try {
  await admin.query(`CREATE SCHEMA "${mapping.schema}"`)
  await admin.query(Mixed.migration(mapping))
  await admin.query(`CREATE ROLE ${runtimeRole} LOGIN PASSWORD '${runtimePassword}';
    CREATE ROLE ${legacyRole} NOLOGIN;
    GRANT USAGE ON SCHEMA "${mapping.schema}" TO ${runtimeRole};
    GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA "${mapping.schema}" TO ${runtimeRole}`)
} finally {
  await admin.end()
}

await Effect.runPromise(
  Effect.gen(function* () {
    const client = yield* Pg.PgClient
    const options = {
      ...mapping,
      client,
      runtimeRole,
      legacyRoles: [legacyRole],
      operationTimeout: Duration.seconds(2),
      operationResponseBudget: Duration.millis(750)
    }
    const refused = yield* Effect.result(
      Mixed.make({ ...options, runtimeRole: legacyRole })
    )
    assert(
      refused._tag === "Failure" &&
        refused.failure instanceof Mixed.MixedReadinessError &&
        refused.failure.check === "runtime-role"
    )
    const mixed = yield* Mixed.make(options)
    const queue = yield* Queue.make("reports")
    const page = yield* Job.make({ name: "report.page", payload: Schema.String })
    const pageProducer = yield* Producer.make("report.request-page").pipe(
      Producer.withSlot("page", page, { queue })
    )
    const group = yield* Group.make("pages", { page })
    const catalog = yield* Api.make("packed.mixed").pipe(Api.addGroup(group))
    const calls: Array<string> = []
    const groupHandlers = Group.handlers(group, (handlers) =>
      handlers.handle("page", (input) =>
        Effect.sync(() => {
          calls.push(`job:${input.payload}`)
        })
      )
    )
    const makeFlow = (version: 1 | 2) =>
      Flow.make({
        name: "report.flow",
        version,
        payload: Schema.String,
        children: {
          left: { job: page, queue, result: Schema.String },
          right: { job: page, queue, result: Schema.String }
        }
      })
    const v1 = yield* makeFlow(1)
    const v2 = yield* makeFlow(2)
    const install = (flow: typeof v1) => {
      const handle = (input: { readonly payload: string }) =>
        Effect.sync(() => {
          calls.push(`child:${flow.version}:${input.payload}`)
          return `v${flow.version}:${input.payload}`
        })
      return Flow.handlers(flow, queue, {
        fanOut: (input, plan) =>
          Effect.succeed([
            plan.group("left", [{ key: "a", payload: `${input.payload}-left` }]),
            plan.group("right", [{ key: "b", payload: `${input.payload}-right` }])
          ]),
        children: { left: handle, right: handle },
        collect: (input, results) =>
          Effect.gen(function* () {
            const [left] = (yield* results.page({ child: "left" })).entries
            const [right] = (yield* results.page({ child: "right" })).entries
            assert(left?._tag === "Completed" && right?._tag === "Completed")
            assert.equal(left.key, "a")
            assert.equal(right.key, "b")
            assert.equal(left.result, `v${flow.version}:${input.payload}-left`)
            assert.equal(right.result, `v${flow.version}:${input.payload}-right`)
            calls.push(`collect:${flow.version}`)
          })
      })
    }
    const flowHandlers = [yield* install(v1), yield* install(v2)]
    const worker = yield* mixed
      .worker(
        { jobs: catalog, flows: flowHandlers },
        {
          queues: [{ queue, concurrency: 2 }]
        }
      )
      .pipe(Effect.provide(groupHandlers))
    const requestPage = (operationId: string, payload: string) =>
      mixed.withTransaction((tx) =>
        pageProducer.enqueueInTransaction(tx, { slot: "page", operationId, payload })
      )
    const enqueuePage = requestPage("page-1", "standalone")
    const enqueueFlow = (flow: typeof v1, operationId = `flow-${flow.version}`) =>
      mixed.withFlowTransaction(flow, (enqueue) =>
        enqueue({
          operation: "report.request-flow",
          operationId,
          queue,
          payload: "root"
        })
      )
    const rolledBack = yield* Effect.result(
      client.withTransaction(
        enqueuePage.pipe(
          Effect.andThen(enqueueFlow(v1)),
          Effect.andThen(Effect.fail("roll back"))
        )
      )
    )
    assert(rolledBack._tag === "Failure")
    assert.equal(rolledBack.failure, "roll back")
    const [standalone, first, second] = yield* client.withTransaction(
      Effect.all([enqueuePage, enqueueFlow(v1), enqueueFlow(v2)])
    )
    assert.equal(standalone._tag, "Inserted")
    assert.equal(first._tag, "Inserted")
    assert.equal(second._tag, "Inserted")
    const before = yield* mixed.inspect(v1, first.jobId)
    assert(Option.isSome(before))
    assert.equal(before.value.phase, "FanOut")
    assert.equal(before.value.state, "Pending")
    assert.deepEqual([...calls], [])
    for (let pass = 0; pass < 5; pass++) {
      yield* worker.drain(queue, { maxJobs: 20 })
      if (calls.length === 7) {
        break
      }
    }
    assert.deepEqual(
      calls.sort((a, b) => a.localeCompare(b)),
      [
        "child:1:root-left",
        "child:1:root-right",
        "child:2:root-left",
        "child:2:root-right",
        "collect:1",
        "collect:2",
        "job:standalone"
      ]
    )
    for (const [flow, jobId] of [
      [v1, first.jobId],
      [v2, second.jobId]
    ] as const) {
      const inspected = yield* mixed.inspect(flow, jobId)
      assert(Option.isSome(inspected))
      assert.equal(inspected.value.phase, "Collect")
      assert.equal(inspected.value.state, "Completed")
      assert.deepEqual(
        inspected.value.children.map((child) => [child.alias, child.state]),
        [
          ["left", "Completed"],
          ["right", "Completed"]
        ]
      )
    }

    // Both corrupt snapshots must be isolated without ending the same drain early.
    for (const [mode, corruption] of [
      ["time", "available_at=-1"],
      ["policy", "available_at=1,policy='{}'::jsonb"]
    ] as const) {
      const bad = yield* requestPage(`bad-${mode}`, "must not run")
      const good = yield* requestPage(`good-${mode}`, `good-${mode}`)
      yield* client.unsafe(`UPDATE ${jobs} SET ${corruption} WHERE id=$1`, [bad.jobId])
      const started = calls.length
      const drained = yield* worker.drain(queue, { maxJobs: 10 })
      assert.equal(drained.claimed, 1)
      assert.deepEqual(calls.slice(started), [`job:good-${mode}`])
      const rows = yield* client.unsafe(
        `SELECT state,lease_token,last_failure_code FROM ${jobs}
         WHERE id IN ($1,$2) ORDER BY (id=$1) DESC`,
        [bad.jobId, good.jobId]
      )
      assert.deepEqual(rows, [
        { state: "Isolated", lease_token: null, last_failure_code: "invalid_artifact" },
        { state: "Completed", lease_token: null, last_failure_code: null }
      ])
    }

    const badKey = yield* enqueueFlow(v1, "bad-child-key")
    yield* worker.drain(queue, { maxJobs: 1 })
    const [left] = yield* client.unsafe<{ child_job_id: string }>(
      `SELECT child_job_id FROM ${members} WHERE parent_job_id=$1 AND alias='left'`,
      [badKey.jobId]
    )
    assert(left)
    yield* client.unsafe(
      `UPDATE ${members} SET child_key='changed' WHERE child_job_id=$1`,
      [left.child_job_id]
    )
    const childSnapshot = () =>
      client.unsafe(
        `SELECT j.state,j.lease_token,m.outcome FROM ${jobs} j
         JOIN ${members} m ON m.child_job_id=j.id WHERE j.id=$1`,
        [left.child_job_id]
      )
    const beforeBadKey = calls.length
    assert.equal((yield* worker.drain(queue, { maxJobs: 1 })).claimed, 1)
    assert.deepEqual(calls.slice(beforeBadKey), ["child:1:root-right"])
    const refusedSlot = yield* worker.drain(queue)
    assert.equal(refusedSlot._tag, "Backoff")
    assert.equal(refusedSlot.claimed, 0)
    assert.deepEqual(yield* childSnapshot(), [
      { state: "Pending", lease_token: null, outcome: null }
    ])
    const corruptProgress = yield* Effect.result(mixed.inspect(v1, badKey.jobId))
    assert(corruptProgress._tag === "Failure")
    assert.equal(corruptProgress.failure.reason, "invalid-artifact")

    // A previous lease cannot be recovered or settled using the altered key.
    yield* client.unsafe(
      `UPDATE ${jobs} SET state='Active',lease_token=gen_random_uuid()::text,lease_expires_at=1
       WHERE id=$1`,
      [left.child_job_id]
    )
    const expired = yield* childSnapshot()
    const recovery = yield* worker.drain(queue)
    assert(recovery._tag === "Idle")
    assert.equal(recovery.recovered, 0)
    assert.deepEqual(yield* childSnapshot(), expired)
    assert.deepEqual(calls.slice(beforeBadKey), ["child:1:root-right"])

    yield* client.unsafe(`UPDATE ${members} SET child_key='a' WHERE child_job_id=$1`, [
      left.child_job_id
    ])
    yield* client.unsafe(
      `UPDATE ${jobs} SET state='Pending',lease_token=NULL,lease_expires_at=NULL WHERE id=$1`,
      [left.child_job_id]
    )
    assert.equal((yield* worker.drain(queue, { maxJobs: 1 })).claimed, 1)
    assert.deepEqual(yield* childSnapshot(), [
      { state: "Completed", lease_token: null, outcome: "Completed" }
    ])
    yield* client.unsafe(
      `UPDATE ${members} SET child_key='changed' WHERE child_job_id=$1`,
      [left.child_job_id]
    )
    assert.equal((yield* worker.drain(queue, { maxJobs: 1 })).claimed, 1)
    const [refusedCollect] = yield* client.unsafe(
      `SELECT state,last_failure_code FROM ${jobs} WHERE id=$1`,
      [badKey.jobId]
    )
    assert.deepEqual(refusedCollect, {
      state: "Isolated",
      last_failure_code: "invalid_flow_result"
    })
    assert.deepEqual(calls.slice(beforeBadKey), [
      "child:1:root-right",
      "child:1:root-left"
    ])

    const linked = yield* enqueueFlow(v1, "bad-linked-clock")
    yield* worker.drain(queue, { maxJobs: 1 })
    yield* client.unsafe(
      `UPDATE ${jobs} SET available_at=-1 WHERE id IN (
         SELECT child_job_id FROM ${members} WHERE parent_job_id=$1 AND alias='left'
       )`,
      [linked.jobId]
    )
    const beforeBadTime = calls.length
    assert.equal((yield* worker.drain(queue, { maxJobs: 1 })).claimed, 1)
    assert.deepEqual(calls.slice(beforeBadTime), ["child:1:root-right"])
    const roots = `"${mapping.schema}"."${Tables.indexPrefix(mapping)}_flows"`
    const [linkedRoot] = yield* client.unsafe(
      `SELECT j.state,r.phase FROM ${jobs} j JOIN ${roots} r ON r.parent_job_id=j.id WHERE j.id=$1`,
      [linked.jobId]
    )
    assert.deepEqual(linkedRoot, { state: "Pending", phase: "Collect" })
    const linkedChildren = yield* client.unsafe(
      `SELECT m.alias,j.state,j.attempts_made::int AS attempts,m.outcome
       FROM ${members} m JOIN ${jobs} j ON j.id=m.child_job_id
       WHERE m.parent_job_id=$1 ORDER BY m.ordinal`,
      [linked.jobId]
    )
    assert.deepEqual(linkedChildren, [
      { alias: "left", state: "Isolated", attempts: 0, outcome: "Isolated" },
      { alias: "right", state: "Completed", attempts: 1, outcome: "Completed" }
    ])
  }).pipe(
    Effect.provide(
      Pg.layer({
        ...connection,
        username: runtimeRole,
        password: Redacted.make(runtimePassword)
      })
    )
  )
)
console.log(
  "Packed mixed PostgreSQL: readiness, rollback, versioned flows, quarantine progress and child identity PASS"
)
