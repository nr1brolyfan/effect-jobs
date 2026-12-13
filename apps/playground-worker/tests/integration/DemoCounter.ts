// Original v4 -> v5 reproduction, with a correctness oracle and committed readback.
import assert from "node:assert/strict"
import * as Schema from "effect/Schema"
import { Pool } from "pg"
import { readQualificationConfiguration } from "./Configuration.ts"
import * as Probe from "./PlaygroundProbe.ts"

const cfg = readQualificationConfiguration()

const counterRow = Schema.decodeUnknownSync(
  Schema.Tuple([
    Schema.Struct({
      current_id: Schema.NonEmptyString,
      sequence: Schema.NumberFromString,
      next_tick: Schema.NumberFromString,
      rotate_at: Schema.NumberFromString,
      retainedJobs: Schema.NumberFromString,
      ids: Schema.Array(Schema.NonEmptyString),
      counts: Schema.Struct({ jobs: Schema.Int, associations: Schema.Int })
    })
  ])
)

const rotationRow = Schema.decodeUnknownSync(
  Schema.Tuple([
    Schema.Struct({
      current_id: Schema.NonEmptyString,
      candidate_id: Schema.NonEmptyString,
      retained_jobs: Schema.NumberFromString
    })
  ])
)

const timeRow = Schema.decodeUnknownSync(Schema.Tuple([Schema.Struct({ now: Schema.NumberFromString })]))

const run = async (runtime: Probe.Counter, schema: string, versions: readonly number[]) => {
  const { migrations, prepare, tick, batch, maxRetainedJobs, Effect } = runtime
  const pool = new Pool({ connectionString: cfg.connectionString, statement_timeout: 5000 })
  const config = { ...cfg, schema, localPrivate: true }
  const outputs: unknown[] = []

  const dbNow = async () =>
    timeRow(
      (await pool.query(`SELECT floor(extract(epoch FROM clock_timestamp())*1000)::text AS now`)).rows
    )[0].now

  const snapshot = async () =>
    counterRow(
      (
        await pool.query(
          `SELECT d.current_id,d.sequence::text,d.next_tick::text,d.rotate_at::text,s.retained_jobs::text AS "retainedJobs",
       ARRAY(SELECT j.id FROM "${schema}".jobs j JOIN "${schema}".associations a ON a.job_id=j.id
             WHERE a.sandbox_id=d.current_id ORDER BY j.id) AS ids,
       jsonb_build_object('jobs',(SELECT count(*) FROM "${schema}".jobs),
                          'associations',(SELECT count(*) FROM "${schema}".associations)) AS counts
     FROM "${schema}".demo_control d JOIN "${schema}".sandboxes s ON s.sandbox_id=d.current_id`
        )
      ).rows
    )[0]

  try {
    await pool.query(`CREATE SCHEMA "${schema}"`)

    const registry = migrations(schema)
    let applied = 0

    for (const version of versions) {
      assert(version <= registry.length)

      for (const migration of registry.slice(applied, version)) {
        await pool.query(migration.sql)
      }

      if (applied === 0) {
        const prepared = await Effect.runPromise(prepare(config))
        assert.equal(prepared.phase, "published", JSON.stringify(prepared))
      }

      applied = version

      // Schedule-only fixture: all jobs and lifecycle states use real producers/workers.
      await pool.query(`UPDATE "${schema}".demo_control SET next_tick=1`)
      const before = await snapshot()
      const expected = batch(before.sequence)
      const startedAt = await dbNow()
      const result = await Effect.runPromise(tick(config))
      const finishedAt = await dbNow()
      assert.equal(result.driverType, version === 4 ? "number" : "bigint")
      assert.equal(result.result.phase, "running")
      const after = await snapshot()
      assert.equal(after.current_id, before.current_id)
      assert.equal(after.rotate_at, before.rotate_at)
      assert.equal(after.retainedJobs, before.retainedJobs + expected.jobs.length)
      assert.equal(after.counts.jobs, before.counts.jobs + expected.jobs.length)
      assert.equal(after.counts.associations, before.counts.associations + expected.jobs.length)
      assert.equal(after.ids.filter((id) => !before.ids.includes(id)).length, expected.jobs.length)
      assert.equal(after.sequence, before.sequence + 1)
      assert(after.next_tick >= startedAt + expected.afterMillis)
      assert(after.next_tick <= finishedAt + expected.afterMillis)
      assert.equal((await Effect.runPromise(tick(config))).result.phase, "waiting")
      assert.deepEqual(await snapshot(), after, "not-due tick must not duplicate/backfill")
      outputs.push({ version, result, expected, before, after })
    }

    // Separate counter-boundary fixture, after the schedule-only reproduction above.
    // No fabricated lifecycle rows. Verify DB/application limits without a 20k-job soak.
    assert.equal(maxRetainedJobs, 20_000)

    await assert.rejects(
      pool.query(`UPDATE "${schema}".sandboxes SET retained_jobs=$1 WHERE demo_owned`, [maxRetainedJobs + 1]),
      { code: "23514", constraint: "sandboxes_retained_jobs_check" }
    )

    await pool.query(`UPDATE "${schema}".sandboxes SET retained_jobs=$1 WHERE demo_owned`, [maxRetainedJobs])
    await pool.query(`UPDATE "${schema}".demo_control SET next_tick=1`)
    const beforeQuota = await snapshot()
    const result = await Effect.runPromise(tick(config))
    assert.equal(result.result.phase, "quota")
    const afterQuota = await snapshot()
    assert.deepEqual(afterQuota.ids, beforeQuota.ids)
    assert.deepEqual(afterQuota.counts, beforeQuota.counts)
    assert.equal(afterQuota.retainedJobs, maxRetainedJobs)
    assert.equal(afterQuota.sequence, beforeQuota.sequence)
    assert.equal(afterQuota.next_tick, beforeQuota.next_tick)
    assert(afterQuota.rotate_at < beforeQuota.rotate_at)
    assert.equal((await Effect.runPromise(tick(config))).result.phase, "preparing")

    const [rotation] = rotationRow(
      (
        await pool.query(
          `SELECT d.current_id,d.candidate_id,s.retained_jobs::text FROM "${schema}".demo_control d JOIN "${schema}".sandboxes s ON s.sandbox_id=d.candidate_id`
        )
      ).rows
    )

    assert.equal(rotation.current_id, beforeQuota.current_id)
    assert.notEqual(rotation.candidate_id, beforeQuota.current_id)
    assert.equal(rotation.retained_jobs, 30)

    console.log(
      JSON.stringify(
        {
          result: "PASS",
          schema,
          versions,
          outputs,
          quota: { beforeQuota, afterQuota, rotation },
          checks: [
            "real driver representation and running due ticks",
            "committed finite jobs/associations/counter and single sequence/schedule advance",
            "not-due tick has no duplicate or backfill",
            "demo DB cap rejects 20001",
            "over-limit batch adds no jobs and requests existing rotation",
            "next tick prepares real 30-job candidate without replacing current"
          ]
        },
        null,
        2
      )
    )
  } finally {
    await pool.end()
  }
}

await Probe.withOriginal("DemoCounterProbe", async (url) => run(await import(url), "demo_counter", [4, 5]))
await run(await Probe.currentCounter(), "demo_counter_current", [7])
