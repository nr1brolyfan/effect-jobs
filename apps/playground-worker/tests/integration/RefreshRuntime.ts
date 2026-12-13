// Foreground, disposable PG/workerd/browser qualification of the refresh integration.
import assert from "node:assert/strict"
import { readFileSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { resolve } from "node:path"
import * as Cookies from "@effect-jobs/playground-contracts/Cookies"
import { JobPage } from "@effect-jobs/playground-contracts/Jobs"
import { SandboxId, SandboxRef, SandboxView } from "@effect-jobs/playground-contracts/Sandbox"
import { chromium, expect, type Browser, type Page } from "@playwright/test"
import { Effect, Schema } from "effect"
import { Pool } from "pg"
import { observeRefresh } from "../../../website/tests/modernization/BrowserObservations.ts"
import { browserTransport } from "./BrowserTransport.ts"
import { readQualificationConfiguration } from "./Configuration.ts"
import { createLocal } from "./Local.ts"

const directory = process.env.PLAYGROUND_EVIDENCE_DIRECTORY
assert(directory)
const evidence = resolve(directory)
const { migrations }: typeof import("./SchemaEntry.js") = await import(`${evidence}/Migrations.mjs`)
const { seed }: typeof import("./RefreshSeed.js") = await import(`${evidence}/RefreshSeed.mjs`)
const cfg = { ...readQualificationConfiguration(), localPrivate: true }
const pool = new Pool({ ...cfg, connectionTimeoutMillis: 2000 })
const requestedQueries: Array<{ cycle: number; cursor: boolean }> = []
const checks: string[] = []
const { observe, counts, network, errors, cspErrors } = browserTransport()
const table = (name: string) => `"${cfg.schema}"."${name}"`
const decodeJobs = Schema.decodeUnknownSync(JobPage)

let local: Awaited<ReturnType<typeof createLocal>> | undefined
let browser: Browser | undefined
let activePage: Page | undefined

try {
  assert.match((await pool.query("SHOW server_version")).rows[0].server_version, /^16\.15/)
  await pool.query(`CREATE SCHEMA "${cfg.schema}"`)

  for (const migration of migrations(cfg.schema)) {
    await pool.query(migration.sql)
  }

  local = await createLocal(cfg, { localPrivate: true })
  const { origin, mf } = local

  assert.equal(
    await (await mf.dispatchFetch(origin + "/Jobs.css")).text(),
    readFileSync("apps/playground/dist/Jobs.css", "utf8")
  )

  browser = await chromium.launch({
    headless: true,
    args: ["--ignore-certificate-errors"]
  })

  const context = await browser.newContext({
    ignoreHTTPSErrors: true,
    viewport: { width: 1440, height: 1000 },
    timezoneId: "Europe/Warsaw"
  })

  const page = await context.newPage()
  activePage = page
  await observe(page)
  const status = () => page.locator(".results-count")

  const connected = () =>
    expect(page.locator(".connection-status")).toHaveAttribute("data-connection", "connected")

  const query = (params: Record<string, string>) =>
    page.evaluate(async (values) => {
      const response = await fetch("/api/jobs?" + new URLSearchParams(values))
      const body: unknown = await response.json()

      return { status: response.status, body }
    }, params)

  const list = async (params: Record<string, string>) => {
    const result = await query(params)
    assert.equal(result.status, 200)

    return decodeJobs(result.body)
  }

  // Every new read cycle revalidates sandbox authority; cursor recovery within
  // that cycle issues one additional list request without another admission.
  let cycle = 0

  page.on("request", (request) => {
    const url = new URL(request.url())

    if (url.pathname === "/api/sandbox") {
      cycle++
    }

    if (url.pathname === "/api/jobs") {
      requestedQueries.push({ cycle, cursor: url.searchParams.has("cursor") })
    }
  })

  await page.goto(local.origin + "/jobs")
  await connected()

  const csrf = (await context.cookies()).find((cookie) => cookie.name === Cookies.names(origin, true).csrf)
  assert(csrf)

  const response = await context.request.post(origin + "/api/sandbox", {
    headers: { Origin: origin, "Content-Type": "application/json", "X-Playground-CSRF": csrf.value }
  })

  assert.equal(response.status(), 200)
  const { ref } = Schema.decodeUnknownSync(SandboxView)(await response.json())

  // Freeze only this disposable sandbox's app-owned generation schedule. Existing
  // auto-job associations are removed before the finite controlled membership fixture.
  await pool.query(`UPDATE ${table("sandboxes")} SET next_generation_at=9000000000000 WHERE sandbox_id=$1`, [
    ref.sandboxId
  ])

  await pool.query(`DELETE FROM ${table("provider_ledger")} WHERE sandbox_id=$1`, [ref.sandboxId])
  await pool.query(`DELETE FROM ${table("associations")} WHERE sandbox_id=$1`, [ref.sandboxId])
  await pool.query(`UPDATE ${table("sandboxes")} SET retained_jobs=0 WHERE sandbox_id=$1`, [ref.sandboxId])
  const ids = await Effect.runPromise(seed(cfg, ref, 51, "pending"))
  // Name is an API-only filter. Let the real worker finish a second kind so
  // the Pending tab selects exactly the same membership without rewriting URLs.
  await Effect.runPromise(seed(cfg, ref, 5, "due"))
  const arrival = ids[0]
  assert(arrival)
  await pool.query(`DELETE FROM ${table("associations")} WHERE job_id=$1`, [arrival])
  const foreign = SandboxRef.make({ sandboxId: SandboxId.make("refresh-foreign"), generation: 1 })

  await pool.query(
    `INSERT INTO ${table("sandboxes")}(sandbox_id,generation,expires_at,credential_hash,next_generation_at) VALUES($1,1,9000000000000,'synthetic-foreign',9000000000000)`,
    [foreign.sandboxId]
  )

  await Effect.runPromise(seed(cfg, foreign, 4, "pending"))

  const params = {
    sandboxId: ref.sandboxId,
    generation: String(ref.generation),
    limit: "20",
    state: "Pending",
    name: "playground.welcome-email"
  }

  await expect.poll(async () => (await list(params)).stats.Completed, { timeout: 20000 }).toBe(5)
  const first = await list(params)
  assert.equal(first.filteredTotal, 50)
  assert.equal(first.items.length, 20)
  assert.equal(first.stats.total, 55)
  assert(first.nextCursor)
  const second = await list({ ...params, cursor: first.nextCursor })
  assert(second.nextCursor)
  const third = await list({ ...params, cursor: second.nextCursor })
  assert.equal(second.filteredTotal, 50)
  assert.equal(third.filteredTotal, 50)
  assert.equal(second.items.length, 20)
  assert.equal(third.items.length, 10)

  assert.equal(new Set([...first.items, ...second.items, ...third.items].map((j) => j.jobId)).size, 50)

  const unfiltered = await list({
    sandboxId: ref.sandboxId,
    generation: "1",
    limit: "50"
  })

  assert.equal(unfiltered.filteredTotal, 55)
  const foreignRead = await query({ ...params, sandboxId: foreign.sandboxId })
  assert.equal(foreignRead.status, 404)
  await page.getByRole("tab", { name: /^Pending/ }).click()
  await expect(status()).toContainText("50 results")
  await expect(page.locator(".job-list tr")).toHaveCount(20)
  assert.equal(await page.getByRole("button", { name: "Page 3", exact: true }).count(), 0)
  await page.screenshot({ path: `${evidence}/real-desktop.png`, fullPage: true })

  checks.push(
    "PG16.15 scoped same-snapshot count 50 vs global55/foreign4; signed 20/20/10 disjoint cursor pages; live count3 without fabricated page3"
  )

  let delayReads = true

  await page.route("**/api/jobs?*", async (route) => {
    const response = await route.fetch()

    if (delayReads) {
      await new Promise((done) => setTimeout(done, 350))
    }

    await route.fulfill({ response })
  })

  const size = page.getByLabel("Rows per page", { exact: true })
  const finishObserving = await observeRefresh(page)
  const start = { ...counts }

  // Actual server alarm signals plus independent browser periodic reads. Delayed
  // deliveries exercise intermediate DOM commits, not merely final screenshots.
  await expect.poll(() => counts.reads, { timeout: 55000 }).toBeGreaterThan(start.reads + 15)
  const stable = await finishObserving()
  writeFileSync(`${evidence}/observations.json`, JSON.stringify(stable, null, 2))
  assert(stable.length > 1)
  assert.equal(new Set(stable.map((n) => JSON.stringify(n))).size, 1, "transient background DOM churn")

  assert(
    stable.every(
      (n) => n.focus && n.scroll && n.mounted && n.connection === "connected" && n.busy === "false"
    )
  )

  assert(counts.frames > start.frames + 5 && counts.sockets === start.sockets)

  checks.push(
    "16 real delayed background reads across repeated server WS alarm signals/browser polls; all transient labels/progress/controls/select/transport/focus/scroll/live announcements stable"
  )

  const page2 = page.getByRole("button", { name: "Page 2", exact: true })
  await page2.focus()
  await page.keyboard.press("Enter")
  await expect(status()).toHaveText("Loading…")
  await expect(page2).not.toHaveAttribute("disabled")
  await expect(page2).toBeFocused()

  await expect(page2).toHaveAttribute("aria-current", "page")
  await expect(page2).toBeFocused()
  const last = page.getByRole("button", { name: "Page 3", exact: true })
  await last.click()
  await expect(page.locator(".job-list tr")).toHaveCount(10)
  await page.getByRole("button", { name: "Previous page", exact: true }).click()

  await expect(page.getByRole("button", { name: "Page 2", exact: true })).toHaveAttribute(
    "aria-current",
    "page"
  )

  delayReads = false

  await pool.query(
    `INSERT INTO ${table("associations")}(sandbox_id,generation,job_id,relations) VALUES($1,1,$2,'{}'::jsonb)`,
    [ref.sandboxId, arrival]
  )

  await expect(status()).toContainText("51 results", { timeout: 12000 })
  assert(!(await page.locator(".job-list .job-id").filter({ hasText: arrival }).count()))
  await page.getByRole("button", { name: "First page", exact: true }).click()
  await expect(page.locator(".job-list .job-id").first()).toHaveText(arrival)
  await size.selectOption("50")
  await expect(status()).toContainText("51 results")
  await expect(page.locator(".job-list tr")).toHaveCount(50)
  await page.getByRole("button", { name: "Page 2", exact: true }).click()
  await expect(page.locator(".job-list tr")).toHaveCount(1)
  const beforeShrink = requestedQueries.length

  // Membership removal is app-owned SQL; never manufacture lifecycle outcomes.
  await pool.query(`DELETE FROM ${table("associations")} WHERE sandbox_id=$1 AND job_id=ANY($2::text[])`, [
    ref.sandboxId,
    ids.slice(5)
  ])

  await expect(page.getByRole("button", { name: "Page 1", exact: true })).toHaveAttribute(
    "aria-current",
    "page"
  )

  await expect(status()).toContainText("5 results")
  const shrinkQueries = requestedQueries.slice(beforeShrink)
  const recovery = shrinkQueries.find((request) => !request.cursor)
  assert(recovery)

  assert.deepEqual(
    shrinkQueries.filter((request) => request.cycle === recovery.cycle).map((request) => request.cursor),
    [true, false],
    "one invalidated cursor and exactly one first-page recovery in the same read cycle"
  )

  await pool.query(`DELETE FROM ${table("associations")} WHERE sandbox_id=$1 AND job_id=ANY($2::text[])`, [
    ref.sandboxId,
    ids.slice(0, 5)
  ])

  await expect(status()).toContainText("0 results")
  await expect(page.locator(".job-list tr")).toHaveCount(0)
  assert.equal((await list(params)).stats.total, 5)

  checks.push(
    "latest visible numbered neighbor works; pre-anchor arrival live count51, first reveals it; 20/50 count; page2 shrink normalizes atomically to5/first and empty0 with independent global5"
  )

  const completed = await list({ ...params, name: "playground.image-processing", state: "Completed" })
  assert.equal(completed.filteredTotal, 5)
  await page.getByRole("tab", { name: /^Completed/ }).click()
  await expect(page.locator(".job-list tr")).toHaveCount(5)
  await expect(page.locator(".job-list .job-id")).toHaveText(completed.items.map((item) => item.jobId))
  const timestamp = page.locator(".updated-cell button").first()
  await timestamp.focus()
  await page.keyboard.press("Enter")
  const popup = page.getByRole("dialog", { name: "Updated", exact: true })
  await expect(popup).toContainText("Europe/Warsaw")
  assert.equal(await popup.getByRole("button", { name: "Close", exact: true }).count(), 0)
  const dt = await timestamp.locator("time").getAttribute("datetime")
  assert(dt)
  await expect(popup).toContainText(dt)
  await page.keyboard.press("Escape")
  await expect(timestamp).toBeFocused()
  await page.keyboard.press("Space")
  await expect(popup).toBeVisible()
  await page.getByRole("heading", { name: "Background Jobs", exact: true }).click()
  await expect(popup).toHaveCount(0)
  await expect(timestamp).toBeFocused()

  const align = await timestamp.evaluate((n) => ({
    button: n.getBoundingClientRect().x,
    time: n.querySelector("time")!.getBoundingClientRect().x,
    cell: n.closest("td")!.getBoundingClientRect().x
  }))

  assert(Math.abs(align.button - align.time) < 2 && align.button - align.cell < 16)
  const require = createRequire(resolve("package.json"))

  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 844 })
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    await page.evaluate(readFileSync(require.resolve("axe-core/axe.min.js"), "utf8"))

    const violations = await page.evaluate(async () =>
      (
        await window.axe.run(document, {
          runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21aa"] }
        })
      ).violations.map((v) => ({ id: v.id, targets: v.nodes.map((n) => n.target) }))
    )

    writeFileSync(`${evidence}/axe-${width}.json`, JSON.stringify(violations, null, 2))
    assert.deepEqual(violations, [])
    await page.screenshot({ path: `${evidence}/real-final-${width}.png`, fullPage: true })
  }

  checks.push(
    "actual compiled timestamp left alignment, ISO/local popover, Enter/Space/Escape/outside/focus without Close; desktop/mobile axe0/CSP/no overflow"
  )

  const beforeDisconnect = counts.sockets
  await context.setOffline(true)

  await page.evaluate(() => {
    for (const ws of window.qualificationSockets) {
      ws.close(1000, "qualification disconnect")
    }
  })

  await expect(page.locator(".connection-status")).toHaveAttribute("data-connection", "reconnecting")
  await context.setOffline(false)
  await connected()
  assert(counts.sockets > beforeDisconnect)
  checks.push("real transport disconnect displays reconnecting and admitted new WS restores connected")

  // Generation and auth are real persisted authority changes, with no fabricated rows.
  await pool.query(`UPDATE ${table("sandboxes")} SET generation=generation+1 WHERE sandbox_id=$1`, [
    ref.sandboxId
  ])

  await expect(page.locator(".job-list tr")).toHaveCount(0)
  assert.equal((await query(params)).status, 409)
  await pool.query(`UPDATE ${table("sandboxes")} SET expires_at=1 WHERE sandbox_id=$1`, [ref.sandboxId])
  await page.getByRole("button", { name: "Refresh reads", exact: true }).click()
  await expect(page.getByRole("button", { name: "Recover session", exact: true })).toBeVisible()
  await expect(page.locator(".job-list tr")).toHaveCount(0)
  assert.equal((await query(params)).status, 401)
  checks.push("real generation fencing409 and DB-time auth expiry401 clear retained rows")
  assert.deepEqual(errors, [])
  assert.deepEqual(cspErrors, [])
  await context.close()
  await local.mf.dispose()
  local = undefined

  await expect
    .poll(
      async () =>
        Number(
          (
            await pool.query(
              "SELECT count(*) AS n FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid()"
            )
          ).rows[0].n
        ),
      { timeout: 8000 }
    )
    .toBe(0)

  writeFileSync(
    `${evidence}/refresh-runtime-receipt.json`,
    JSON.stringify(
      {
        result: "PASS",
        checks,
        observations: stable,
        network,
        requestedQueries,
        ...counts,
        browser: browser.version(),
        port: new URL(origin).port,
        remainingSessions: 0,
        finishedAt: new Date().toISOString()
      },
      null,
      2
    )
  )

  console.log(JSON.stringify({ result: "PASS", checks, ...counts }))
} catch (error) {
  if (activePage) {
    await activePage.screenshot({ path: `${evidence}/failure.png`, fullPage: true }).catch(() => {})
  }

  const failure = {
    result: "FAIL",
    checks,
    ...counts,
    failureClass: error instanceof Error ? error.name : "Unknown",
    site: error instanceof Error ? error.stack?.match(/RefreshRuntime\.ts:\d+:\d+/)?.[0] : undefined
  }

  writeFileSync(
    `${evidence}/failure-diagnostics.json`,
    JSON.stringify({ ...failure, network, requestedQueries, errors, cspErrors }, null, 2)
  )

  console.error(JSON.stringify(failure))
  process.exitCode = 1
} finally {
  try {
    await browser?.close()
  } finally {
    try {
      await local?.mf.dispose()
    } finally {
      await pool.end()
    }
  }
}
