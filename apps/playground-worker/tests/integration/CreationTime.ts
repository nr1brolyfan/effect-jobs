// Real PG + production workerd + browser. Only fresh config from BrowserRunOwned.py.
import assert from "node:assert/strict"
import { writeFileSync } from "node:fs"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { JobDetail } from "@effect-jobs/playground-contracts/Jobs"
import { SandboxView } from "@effect-jobs/playground-contracts/Sandbox"
import { chromium, expect, type Browser } from "@playwright/test"
import * as Schema from "effect/Schema"
import { Pool } from "pg"
import { readQualificationConfiguration } from "./Configuration.ts"
import { createLocal } from "./Local.ts"

assert(process.env.PLAYGROUND_EVIDENCE_DIRECTORY)
const out = resolve(process.env.PLAYGROUND_EVIDENCE_DIRECTORY)

const { migrations }: typeof import("./SchemaEntry.js") = await import(
  pathToFileURL(resolve(out, "Migrations.mjs")).href
)

const cfg = readQualificationConfiguration()
const decodeSandbox = Schema.decodeUnknownSync(SandboxView)
const isDetail = Schema.is(JobDetail)

const pool = new Pool({
  host: "127.0.0.1",
  ...cfg,
  connectionTimeoutMillis: 2000,
  statement_timeout: 5000
})

const report: {
  checks: string[]
  success: boolean
  snapshots: { mode: string; jobId: string; createdAt: number; iso: string }[]
  cleanup: Record<string, boolean>
} = { checks: [], success: false, snapshots: [], cleanup: {} }

let browser: Browser | undefined
let host: Awaited<ReturnType<typeof createLocal>> | undefined
const table = (name: string) => `"${cfg.schema}"."${name}"`

// Independent v6 physical policy fixture: durable maxAttempts predates the
// public maxFinalizedAttempts spelling. Do not seed a public DTO into storage.
const legacyPolicy = {
  leaseDurationMillis: 90000,
  attemptTimeoutMillis: 30000,
  maxAttempts: 3,
  maxStalledCount: 1,
  retrySchedule: { _tag: "FixedDelayV1", delayMillis: 5000 },
  completedRetention: { _tag: "Duration", millis: 7776000000 },
  deadRetention: { _tag: "Forever" }
}

try {
  await pool.query(`CREATE SCHEMA "${cfg.schema}"`)
  const descriptors = migrations(cfg.schema)

  for (const migration of descriptors.slice(0, -1)) {
    await pool.query(migration.sql)
  }

  const creation = descriptors.at(-1)
  assert(creation)
  assert.equal(creation.id, "playground-job-creation-time-v7")

  await pool.query(
    `INSERT INTO ${table("jobs")}(id,operation,operation_id,slot,queue,kind,version,policy,state,available_at,updated_at)
    VALUES ('legacy-created-unknown','legacy','legacy','job','legacy','legacy',1,$1,'Pending',253402300799999,123)`,
    [legacyPolicy]
  )

  await pool.query(creation.sql)

  const legacyRow = (
    await pool.query(`SELECT created_at,policy FROM ${table("jobs")} WHERE id='legacy-created-unknown'`)
  ).rows[0]

  assert.equal(legacyRow.created_at, null)
  assert.deepEqual(legacyRow.policy, legacyPolicy)
  assert.equal(legacyRow.policy.maxAttempts, 3)
  assert.equal(Object.hasOwn(legacyRow.policy, "maxFinalizedAttempts"), false)
  const local = await createLocal(cfg, { https: false, localPrivate: true })
  host = local
  assert.notEqual(new URL(local.origin).port, "8787")
  browser = await chromium.launch({ headless: true })

  const context = await browser.newContext({
    timezoneId: "Europe/Warsaw",
    viewport: { width: 1400, height: 1000 }
  })

  const page = await context.newPage()
  const errors: string[] = []
  page.on("pageerror", (e) => errors.push(e.message))

  const inspect = async (prefix: "/jobs" | "/demo") => {
    await page.goto(local.origin + prefix)

    await expect(page.getByRole("table", { name: "Background jobs" })).toBeVisible({
      timeout: 60000
    })

    const opener = page.locator("button[data-job-id]").first()
    await expect(opener).toBeVisible()
    const id = await opener.getAttribute("data-job-id")
    assert(id)
    const row = (await pool.query(`SELECT created_at FROM ${table("jobs")} WHERE id=$1`, [id])).rows[0]
    assert.ok(Number(row.created_at) > 0)
    const iso = new Date(Number(row.created_at)).toISOString()
    await opener.click()
    const drawer = page.getByRole("dialog", { name: "Quick job details" })
    const created = drawer.getByRole("button", { name: /^Creation time:/ })
    await expect(created.locator("time")).toHaveAttribute("datetime", iso)
    await created.click()
    await expect(page.getByText("Local · Europe/Warsaw", { exact: true })).toBeVisible()
    await expect(page.getByText("UTC", { exact: true })).toBeVisible()
    await expect(page.getByText(iso, { exact: true })).toBeVisible()

    await page.screenshot({
      animations: "disabled",
      path: `${out}/${prefix.slice(1)}-creation-local-utc.png`
    })

    await page.keyboard.press("Escape")
    await drawer.getByRole("button", { name: "Open full details", exact: true }).click()
    const full = page.getByRole("region", { name: "Job details", exact: true })

    await expect(full.getByRole("button", { name: /^Creation time:/ }).locator("time")).toHaveAttribute(
      "datetime",
      iso
    )

    await page.screenshot({
      animations: "disabled",
      path: `${out}/${prefix.slice(1)}-creation-full.png`
    })

    report.snapshots.push({
      mode: prefix,
      jobId: id,
      createdAt: Number(row.created_at),
      iso
    })

    report.checks.push(`${prefix}: actual durable Created in drawer/full page; exact local/UTC popover`)
  }

  await inspect("/jobs")
  const csrf = (await context.cookies()).find((cookie) => cookie.name.includes("csrf"))?.value
  assert(csrf)

  const response = await context.request.post(local.origin + "/api/sandbox", {
    headers: {
      Origin: local.origin,
      "X-Playground-CSRF": csrf,
      "Content-Type": "application/json"
    }
  })

  assert.equal(response.status(), 200)
  const sandbox = decodeSandbox(await response.json()).ref

  await pool.query(
    `INSERT INTO ${table("associations")}(sandbox_id,generation,job_id,relations) VALUES ($1,$2,'legacy-created-unknown','{}')`,
    [sandbox.sandboxId, sandbox.generation]
  )

  const legacyDetailUrl = new URL("/api/jobs/detail", local.origin)
  legacyDetailUrl.searchParams.set("sandboxId", sandbox.sandboxId)
  legacyDetailUrl.searchParams.set("generation", String(sandbox.generation))
  legacyDetailUrl.searchParams.set("jobId", "legacy-created-unknown")
  const legacyDetailResponse = await context.request.get(legacyDetailUrl.href)
  assert.equal(legacyDetailResponse.status(), 200)
  const legacyDetail: unknown = await legacyDetailResponse.json()
  assert(isDetail(legacyDetail))
  assert.equal(legacyDetail.job.jobId, "legacy-created-unknown")
  assert.equal(legacyDetail.createdAt, null)
  report.checks.push("legacy physical v6 policy and authenticated detail API preserve null creation time")
  await page.goto(`${local.origin}/jobs/legacy-created-unknown?generation=${sandbox.generation}`)
  const full = page.getByRole("region", { name: "Job details", exact: true })
  await expect(full.getByLabel("Creation time not recorded", { exact: true })).toHaveText("—")
  await expect(full.getByRole("button", { name: /^Creation time:/ })).toHaveCount(0)

  await page.screenshot({
    animations: "disabled",
    path: `${out}/legacy-creation-unknown.png`
  })

  report.checks.push("populated pre-v7 legacy row: null, accessible unknown dash and no invented time")
  // The legacy fixture has no consumer. Observe both sides of lease expiry
  // without a racing handler or a browser-clock countdown.
  assert.equal(legacyDetail.leaseObservation, null)

  const dbMillis = async () =>
    Number((await pool.query("SELECT floor(extract(epoch FROM clock_timestamp())*1000) AS ms")).rows[0].ms)

  const checkTime = async (timestamp: number, before: number) => {
    const after = await dbMillis()
    assert.ok(timestamp >= before && timestamp <= after, "lease observation outside database clock bounds")
  }

  for (const [deadline, expected, label] of [
    [253402300799999, "Held", "Valid lease — handler progress unknown"],
    [1, "Expired", "Expired — awaiting recovery"]
  ] as const) {
    await pool.query(
      `UPDATE ${table("jobs")} SET state='Active',lease_token='private-lease-test-token',lease_expires_at=$1 WHERE id='legacy-created-unknown'`,
      [deadline]
    )

    const before = await dbMillis()
    const observed = await context.request.get(legacyDetailUrl.href)
    assert.equal(observed.status(), 200)
    const detail: unknown = await observed.json()
    assert(isDetail(detail) && detail.leaseObservation)
    assert.equal(detail.job.state, "Active")
    assert.equal(detail.leaseObservation.status, expected)
    await checkTime(detail.leaseObservation.observedAt, before)
    assert.equal(detail.leaseObservation.observedAt < deadline, expected === "Held")
    assert.equal(detail.eligibility.redrive.enabled, false)
    assert.equal(detail.eligibility.correctedRedrive.enabled, false)
    assert(!JSON.stringify(detail).includes("private-lease-test-token"))
    const beforeReload = await dbMillis()

    const [pageDetail] = await Promise.all([
      page.waitForResponse((response) => {
        const url = new URL(response.url())

        return (
          url.pathname === legacyDetailUrl.pathname &&
          url.searchParams.get("jobId") === "legacy-created-unknown" &&
          response.ok()
        )
      }),
      page.reload()
    ])

    const visible: unknown = await pageDetail.json()
    assert(isDetail(visible) && visible.leaseObservation)
    const { leaseObservation } = visible
    await checkTime(leaseObservation.observedAt, beforeReload)
    await expect(full.getByText(label, { exact: false })).toBeVisible()

    await expect(full.getByRole("button", { name: /^Lease observed:/ }).locator("time")).toHaveAttribute(
      "datetime",
      new Date(leaseObservation.observedAt).toISOString()
    )
  }

  report.checks.push("Active lease classified at DB observation time; no token or redrive capability exposed")
  await inspect("/demo")
  const demo = decodeSandbox(await (await context.request.get(local.origin + "/api/demo")).json())
  assert.equal(demo.capabilities.runScenario, false)
  assert.equal(demo.capabilities.resetSandbox, false)

  const denied = await context.request.post(local.origin + "/api/demo/scenarios", {
    data: {}
  })

  assert.notEqual(denied.status(), 200)
  report.checks.push("demo remains read only")
  assert.deepEqual(errors, [])
  report.success = true
} finally {
  for (const entry of [
    ["browser", () => browser?.close()],
    ["nativeHost", () => host?.mf.dispose()],
    ["pool", () => pool.end()]
  ] as const) {
    try {
      await entry[1]()
      report.cleanup[entry[0]] = true
    } catch {
      report.cleanup[entry[0]] = false
      report.success = false
    }
  }

  writeFileSync(`${out}/browser-receipt.json`, JSON.stringify(report, null, 2) + "\n")
}

if (Object.values(report.cleanup).some((closed) => !closed)) {
  throw new Error("Creation-time resource cleanup failed")
}
