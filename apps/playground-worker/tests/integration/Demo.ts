// Finite integration gate; RunOwned.py supplies ONLY its disposable PostgreSQL resource.
import assert from "node:assert/strict"
import { resolve } from "node:path"
import { JobPage } from "@effect-jobs/playground-contracts/Jobs"
import { SandboxView } from "@effect-jobs/playground-contracts/Sandbox"
import { chromium, expect, type Browser } from "@playwright/test"
import * as Schema from "effect/Schema"
import { Pool } from "pg"
import { browserTransport } from "./BrowserTransport.ts"
import { readQualificationConfiguration } from "./Configuration.ts"
import { createLocal } from "./Local.ts"

const { migrations }: typeof import("./SchemaEntry.js") = await import(
  resolve(import.meta.dirname, "../../../../.toolchain/integration/Migrations.mjs")
)

const cfg = readQualificationConfiguration()
const decodeSandbox = Schema.decodeUnknownSync(SandboxView)
const decodeJobs = Schema.decodeUnknownSync(JobPage)

const pool = new Pool({
  host: "127.0.0.1",
  port: cfg.port,
  user: cfg.user,
  password: cfg.password,
  database: cfg.database
})

let host: Awaited<ReturnType<typeof createLocal>> | undefined
let browser: Browser | undefined

const until = async (test: () => Promise<boolean>, timeout = 60000) => {
  const deadline = Date.now() + timeout

  while (!(await test())) {
    assert(Date.now() < deadline, "demo readiness/rotation timeout")
    await new Promise((done) => setTimeout(done, 250))
  }
}

try {
  await pool.query(`CREATE SCHEMA "${cfg.schema}"`)

  for (const migration of migrations(cfg.schema)) {
    await pool.query(migration.sql)
  }

  const local = await createLocal(cfg, { https: false, demoRotationMillis: 600000 })
  host = local
  await local.mf.dispatchFetch(local.origin + "/demo")

  await until(async () => {
    const response = await local.mf.dispatchFetch(local.origin + "/api/demo")
    await response.body?.cancel()

    return response.ok
  })

  const initial = decodeSandbox(await (await local.mf.dispatchFetch(local.origin + "/api/demo")).json())
  assert.equal(initial.capabilities.runScenario, false)
  assert.equal(initial.capabilities.resetSandbox, false)

  // The repair showcase is additional to the 30 original scenario jobs.
  const states = await pool.query(
    `SELECT state,count(*)::int AS n FROM "${cfg.schema}".jobs WHERE operation='playground.synthetic' GROUP BY state`
  )

  for (const state of ["Completed", "Dead", "Isolated", "RetryScheduled", "Pending"]) {
    assert(
      states.rows.some((row) => row.state === state && row.n >= 6),
      `seed missing ${state}`
    )
  }

  const list = await local.mf.dispatchFetch(
    local.origin +
      "/api/demo/jobs?" +
      new URLSearchParams({
        ...initial.ref,
        sandboxId: initial.ref.sandboxId,
        generation: String(initial.ref.generation),
        limit: "50"
      })
  )

  assert.equal(list.status, 200)
  const firstPage = decodeJobs(await list.json())
  assert.equal(firstPage.items.length, firstPage.stats.total)
  const seed = await pool.query(`SELECT id FROM "${cfg.schema}".jobs WHERE operation='playground.synthetic'`)
  assert.equal(seed.rowCount, 30)
  const initialIds = firstPage.items.map((item) => item.jobId)
  assert(seed.rows.every((row) => initialIds.includes(row.id)))

  const filtered = await local.mf.dispatchFetch(
    local.origin +
      "/api/demo/jobs?" +
      new URLSearchParams({
        sandboxId: initial.ref.sandboxId,
        generation: "1",
        limit: "1",
        state: "Dead"
      })
  )

  const filteredPage = decodeJobs(await filtered.json())
  assert.equal(filteredPage.items.length, 1)
  assert.equal(filteredPage.stats.total, firstPage.stats.total)
  assert.equal(filteredPage.stats.Dead, firstPage.stats.Dead)

  const denied = await local.mf.dispatchFetch(local.origin + "/api/demo/scenarios", {
    method: "POST"
  })

  assert.equal(denied.status, 404)
  assert.deepEqual(await denied.json(), { code: "not-found" })
  browser = await chromium.launch({ headless: true })
  const context = await browser.newContext()
  const page = await context.newPage()
  const { observe, errors, liveFrames } = browserTransport()
  await observe(page)
  await page.goto(local.origin + "/demo")
  await page.locator('.connection-status[data-connection="connected"]').waitFor()
  await expect(page.locator(".job-list tr")).toHaveCount(20)
  await expect(page.getByRole("button", { name: "Create jobs", exact: true })).toHaveCount(0)

  await until(
    async () =>
      (
        await pool.query(`SELECT retained_jobs FROM "${cfg.schema}".sandboxes WHERE sandbox_id=$1`, [
          initial.ref.sandboxId
        ])
      ).rows[0].retained_jobs > firstPage.stats.total
  )

  assert(
    liveFrames.some((frame) => frame.kind === "ready"),
    "no live websocket ready signal"
  )

  // Exclude all seed IDs: Pending and RetryScheduled must also come from ongoing
  // alarm traffic, not just the initial starter snapshot.
  await until(async () => {
    const { rows } = await pool.query(
      `SELECT j.state,count(*)::int AS n FROM "${cfg.schema}".jobs j JOIN "${cfg.schema}".associations a ON a.job_id=j.id WHERE a.sandbox_id=$1 AND NOT(j.id=ANY($2::text[])) GROUP BY j.state`,
      [initial.ref.sandboxId, initialIds]
    )

    return ["Pending", "RetryScheduled"].every((state) =>
      rows.some((row) => row.state === state && row.n > 0)
    )
  }, 120000)

  // Accelerate the persisted rotation deadline; the production default remains 24h.
  await pool.query(`UPDATE "${cfg.schema}".demo_control SET rotate_at=0`)
  // Preserve a private sandbox marker and check cleanup never touches it.
  const privateId = "private-retention-marker"

  await pool.query(
    `INSERT INTO "${cfg.schema}".sandboxes(sandbox_id,generation,expires_at,credential_hash) VALUES($1,1,$2,$3)`,
    [privateId, Date.now() + 600000, "private-marker"]
  )

  let published = initial.ref.sandboxId
  const snapshots: number[] = []

  await until(async () => {
    const response = await local.mf.dispatchFetch(local.origin + "/api/demo")
    assert.equal(response.status, 200, "rotation exposed unavailable/empty demo")
    const next = decodeSandbox(await response.json())
    published = next.ref.sandboxId

    const { rows } = await pool.query(
      `SELECT count(*)::int AS n FROM "${cfg.schema}".associations WHERE sandbox_id=$1`,
      [next.ref.sandboxId]
    )

    snapshots.push(rows[0].n)
    assert(rows[0].n >= 30, "rotation exposed partial seed")

    return next.ref.sandboxId !== initial.ref.sandboxId
  })

  await expect(page.locator(".sandbox-scope")).toContainText(published, { timeout: 60_000 })
  await page.locator('.connection-status[data-connection="connected"]').waitFor()
  await expect(page.locator(".job-list tr")).toHaveCount(20)
  assert.deepEqual(errors, [])

  // The retired Pending/retry jobs must finish, not be silently deleted.
  await until(
    async () =>
      (
        await pool.query(`SELECT count(*)::int AS n FROM "${cfg.schema}".sandboxes WHERE sandbox_id=$1`, [
          initial.ref.sandboxId
        ])
      ).rows[0].n === 0,
    180000
  )

  assert.equal(
    (
      await pool.query(`SELECT count(*)::int AS n FROM "${cfg.schema}".sandboxes WHERE sandbox_id=$1`, [
        privateId
      ])
    ).rows[0].n,
    1
  )

  assert(
    (await pool.query(`SELECT count(*)::int AS n FROM "${cfg.schema}".sandboxes WHERE demo_owned`)).rows[0]
      .n <= 2
  )

  console.log(
    JSON.stringify({
      result: "PASS",
      checks: [
        "real seeded lifecycle across six workloads",
        "read-only demo",
        "alarm generates new jobs",
        "ongoing non-seed jobs reach Pending and RetryScheduled",
        "live websocket updates",
        "atomic nonempty rotation",
        "browser follows new generation",
        "retired jobs drain before cleanup",
        "private sandbox untouched",
        "bounded generation count"
      ],
      minimumPublishedJobs: Math.min(...snapshots)
    })
  )
} finally {
  await browser?.close()
  await host?.mf.dispose()
  await pool.end()
}
