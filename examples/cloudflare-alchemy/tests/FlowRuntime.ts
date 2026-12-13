import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { createPool } from "drizzle-orm/postgres/client"
import * as Flow from "effect-jobs/PostgreSqlFlow"
import * as Schema from "effect-jobs/PostgreSqlSchema"
import * as S from "effect/Schema"
import * as Runtime from "miniflare"

const Child = S.Tuple([S.NonEmptyString, S.String, S.String.pipe(S.NullOr)])
const Calls = S.Array(S.Tuple([S.String, S.NonEmptyString, S.Int]))

const snapshotRow = S.decodeUnknownSync(
  S.Tuple([
    S.Struct({
      state: S.String,
      phase: S.String,
      unleased: S.Boolean,
      due: S.Boolean,
      // Both aggregates are NULL before the first alarm publishes the plan.
      children: S.Tuple([Child, Child]).pipe(S.NullOr),
      calls: Calls.pipe(S.NullOr)
    })
  ])
)

const started = S.decodeUnknownSync(S.Struct({ _tag: S.String, jobId: S.NonEmptyString }))
const drained = S.decodeUnknownSync(S.Struct({ result: S.Struct({ claimed: S.Int }), alarm: S.Int }))

const database = process.env.EXAMPLE_TEST_DATABASE_URL
assert(database, "Use the task-owned disposable PostgreSQL database")
const mapping = Schema.tables({ schema: "alchemy_flow_probe" })
const { jobs } = Schema.relations(mapping)
const prefix = Schema.indexPrefix(mapping)
const roots = `"${mapping.schema}"."${prefix}_flows"`
const members = `"${mapping.schema}"."${prefix}_flow_members"`

const admin = createPool({
  url: database,
  connectTimeout: 2000,
  max: 1,
  reconnect: false
})

try {
  await admin.query(`CREATE SCHEMA "${mapping.schema}"`)

  try {
    // The pinned driver runs one statement per query. Keep the migration's DO block whole.
    const ddl = Flow.migration(mapping)
    const blockEnd = "$effect_jobs_flow$;"
    assert(ddl.includes(blockEnd))
    const boundary = ddl.indexOf(blockEnd) + blockEnd.length

    for (const statement of [
      ...Schema.migration(mapping).split(";"),
      ddl.slice(0, boundary),
      ...ddl.slice(boundary).split(";")
    ].filter((sql) => sql.trim())) {
      await admin.query(statement)
    }

    await admin.query(`CREATE TABLE alchemy_flow_probe.calls (
      ordinal bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      stage text NOT NULL, job_id text NOT NULL, value int NOT NULL
    )`)

    const script = readFileSync(".toolchain/worker.mjs", "utf8")

    const run = async (storagePath?: string) => {
      const start = () =>
        new Runtime.Miniflare(
          Runtime.convertV4MiniflareOptions({
            modules: true,
            script,
            compatibilityDate: "2026-10-01",
            compatibilityFlags: ["nodejs_compat"],
            durableObjects: { FLOW: { className: "FlowProbe", useSQLite: true } },
            ...(storagePath === undefined ? {} : { resourcePersistencePath: storagePath }),
            bindings: { FLOW_RESTART: storagePath !== undefined },
            hyperdrives: { PG: database }
          })
        )

      let mf: Runtime.Miniflare | undefined = start()

      try {
        const call = async (path: "flow-start" | "flow-child") => {
          assert(mf)

          const response = await mf.dispatchFetch(`https://example.invalid/${path}`, {
            method: "POST"
          })

          assert.equal(response.status, 200)

          return response.json()
        }

        const root = started(await call("flow-start"))
        assert.equal(root._tag, "Inserted")

        const read = async () =>
          snapshotRow(
            (
              await admin.query(
                `SELECT j.state, r.phase, j.lease_expires_at IS NULL AS unleased,
          j.available_at <= floor(extract(epoch FROM clock_timestamp()) * 1000) AS due,
          (SELECT jsonb_agg(jsonb_build_array(m.child_job_id, c.state, m.outcome) ORDER BY m.child_key)
             FROM ${members} m JOIN ${jobs} c ON c.id=m.child_job_id WHERE m.parent_job_id=j.id) AS children,
           (SELECT jsonb_agg(jsonb_build_array(stage, job_id, value) ORDER BY ordinal)
              FROM alchemy_flow_probe.calls calls
             WHERE calls.job_id=j.id OR EXISTS (SELECT 1 FROM ${members} m
                    WHERE m.parent_job_id=j.id AND m.child_job_id=calls.job_id)) AS calls
         FROM ${jobs} j JOIN ${roots} r ON r.parent_job_id=j.id WHERE j.id=$1`,
                [root.jobId],
                { mode: "object" }
              )
            ).rows
          )[0]

        const awaitState = async (state: string, deadline: number) => {
          let snapshot = await read()

          while (snapshot.state !== state && Date.now() < deadline) {
            await delay(100)
            snapshot = await read()
          }

          assert.equal(snapshot.state, state, JSON.stringify(snapshot))

          return snapshot
        }

        const fanOut = await awaitState("WaitingChildren", Date.now() + 15_000)
        assert.equal(fanOut.phase, "WaitingChildren")
        assert.equal(fanOut.unleased, true)
        assert(fanOut.children)
        const [[a], [b]] = fanOut.children

        assert.deepEqual(fanOut.children, [
          [a, "Pending", null],
          [b, "Pending", null]
        ])

        const published = [["fan-out", root.jobId, 3]]
        assert.deepEqual(fanOut.calls, published)

        const settled = [
          [a, "Completed", "Completed"],
          [b, "Completed", "Completed"]
        ]

        const assertChildCalls = (calls: typeof Calls.Type) => {
          assert.deepEqual(
            new Map(calls.map((call) => [call[1], [call[0], call[2]]])),
            new Map([
              [a, ["child", 3]],
              [b, ["child", 4]]
            ])
          )
        }

        if (storagePath !== undefined) {
          // Dispose the old host completely, not just the DO instance. Reopen the
          // same namespace on disk without sending any request to the new host.
          await mf.dispose()
          mf = undefined
          assert.deepEqual(await read(), fanOut, "no child was drained before shutdown")
          mf = start()
          await mf.ready
          const completed = await awaitState("Completed", Date.now() + 75_000)
          assert.equal(completed.unleased, true)
          assert.deepEqual(completed.children, settled)
          assert(completed.calls)
          assert.equal(completed.calls.length, 4)
          assert.deepEqual(completed.calls.slice(0, 1), published)
          assertChildCalls(completed.calls.slice(1, 3))
          assert.deepEqual(completed.calls[3], ["collect", root.jobId, 14])

          console.log(
            "native Alchemy/workerd alarms resumed both PostgreSQL flow queues after restart, with no request or repeated handlers PASS"
          )

          return
        }

        const first = drained(await call("flow-child"))
        assert.equal(first.result.claimed, 1)
        assert(first.alarm > Date.now() + 30_000, "Idle must keep the finite repair alarm")
        const waiting = await read()
        assert.equal(waiting.state, "WaitingChildren")
        assert.equal(waiting.phase, "WaitingChildren")
        assert.equal(waiting.unleased, true)
        assert(waiting.children)

        assert.deepEqual(
          waiting.children
            .map((entry) => [entry[1], entry[2]] as const)
            .sort((left, right) => left[0].localeCompare(right[0])),
          [
            ["Completed", "Completed"],
            ["Pending", null]
          ]
        )

        const last = drained(await call("flow-child"))
        assert.equal(last.result.claimed, 1)
        assert.equal(last.alarm, first.alarm, "child settlement did not nudge the parent")
        const ready = await read()
        assert.equal(ready.state, "Pending")
        assert.equal(ready.phase, "Collect")
        assert.equal(ready.unleased, true)
        assert.equal(ready.due, true)
        assert.deepEqual(ready.children, settled)
        assert(ready.calls)
        assert.equal(ready.calls.length, 3)
        assert.deepEqual(ready.calls.slice(0, 1), published)
        assertChildCalls(ready.calls.slice(1))

        // No more requests or explicit alarm delivery. PostgreSQL reads cannot trigger work.
        const completed = await awaitState("Completed", last.alarm + 15_000)
        assert(Date.now() >= last.alarm, "parent waited for its prearmed repair deadline")
        assert.equal(completed.unleased, true)
        assert.deepEqual(completed.children, ready.children)
        assert.deepEqual(completed.calls, [...ready.calls, ["collect", root.jobId, 14]])

        console.log(
          "native Alchemy/workerd repair alarm completed a PostgreSQL flow after the last child's wake was omitted; collect once with both typed results PASS"
        )
      } finally {
        await mf?.dispose()
      }
    }

    const persist = await mkdtemp(join(tmpdir(), "effect-jobs-worker-restart-"))

    try {
      // Disjoint queues and DO instances; overlap the two native repair waits.
      const results = await Promise.allSettled([run(), run(persist)])

      for (const result of results) {
        if (result.status === "rejected") {
          throw result.reason
        }
      }
    } finally {
      await rm(persist, { recursive: true })
    }
  } finally {
    await admin.query(`DROP SCHEMA "${mapping.schema}" CASCADE`)
  }
} finally {
  await admin.end()
}
