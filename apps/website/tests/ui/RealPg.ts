import assert from "node:assert/strict"
import { rmSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { resolve } from "node:path"
import { Effect } from "effect"
import { Pool } from "pg"
import * as Crypto from "../../../../packages/playground-contracts/dist/SyntheticCryptoFixture.js"
// Finite real PostgreSQL + production workerd/Client/Chromium qualification FFI.
import { readQualificationConfiguration } from "../../../playground-worker/tests/integration/Configuration.ts"
import { createLocal } from "../../../playground-worker/tests/integration/Local.ts"

const require = createRequire(resolve("apps/playground-worker/package.json"))
const { chromium, expect } = require("@playwright/test") as typeof import("@playwright/test")
const evidence = resolve(process.env.PLAYGROUND_EVIDENCE_DIRECTORY ?? ".toolchain/integration")
const receipt = resolve(evidence, "runtime-result.json")
rmSync(receipt, { force: true })
const cfg = readQualificationConfiguration()
const { migrations } = await import(process.env.PLAYGROUND_MIGRATIONS_MODULE ?? `${evidence}/Migrations.mjs`)

const checks: string[] = [],
  errors: string[] = [],
  requests: Array<{ url: string; method: string; body: string }> = [],
  logs: string[] = []

let stage = "migrations"

try {
  await using scope = new AsyncDisposableStack()

  const pool = new Pool({
    host: "127.0.0.1",
    port: cfg.port,
    user: cfg.user,
    password: cfg.password,
    database: cfg.database,
    connectionTimeoutMillis: 2000,
    statement_timeout: 5000
  })

  scope.defer(() => pool.end())
  const pgVersion = (await pool.query("SHOW server_version")).rows[0]!.server_version
  assert.match(pgVersion, /^16\.15(?:\s|$)/)
  await pool.query(`CREATE SCHEMA "${cfg.schema}"`)

  for (const migration of migrations(cfg.schema)) {
    await pool.query(migration.sql)
  }

  stage = "native host and browser startup"
  const local = await createLocal(cfg, { https: false, localPrivate: true })
  scope.defer(local.mf.dispose)
  const browser = await chromium.launch({ headless: true })
  scope.defer(() => browser.close())

  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    permissions: ["clipboard-read", "clipboard-write"]
  })

  const page = await context.newPage()
  const sockets: import("@playwright/test").WebSocket[] = []
  page.on("websocket", (socket) => sockets.push(socket))
  const socketPath = (socket: import("@playwright/test").WebSocket) => new URL(socket.url()).pathname
  page.on("pageerror", () => errors.push("pageerror"))
  page.on("request", (r) => requests.push({ url: r.url(), method: r.method(), body: r.postData() ?? "" }))
  page.on("console", (m) => logs.push(m.text()))
  stage = "private admission and stored encrypted payload"
  await page.goto(local.origin + "/jobs")

  await expect(page.locator("button[data-job-id]").first()).toBeVisible({
    timeout: 30000
  })

  const rows = (
    await pool.query(
      `SELECT j.id, p.payload FROM "${cfg.schema}".jobs j JOIN "${cfg.schema}".job_payloads p ON p.job_id=j.id WHERE j.kind='playground.synthetic-document-export'`
    )
  ).rows

  assert(rows.length > 0, "private issuance must persist a synthetic encrypted starter")
  const job = rows[0]
  const encoded = JSON.parse(Buffer.from(job.payload).toString("utf8"))
  const document = await Effect.runPromise(Crypto.openSyntheticDocument(encoded.document))
  await page.getByRole("button", { name: job.id, exact: true }).click()
  await expect(page.getByRole("dialog")).toBeVisible()
  const code = page.getByLabel("Demo unlock code", { exact: true })
  const readable = page.getByLabel("Readable payload", { exact: true })
  await code.fill("wrong")
  await page.getByRole("button", { name: "Unlock locally", exact: true }).click()

  await expect(page.getByRole("region", { name: "Job payload" }).getByRole("status")).toContainText(
    "authentication failed"
  )

  await expect(readable).toHaveCount(0)
  const beforeUnlock = requests.length
  await code.fill("123")
  await code.press("Enter")
  await expect(readable).toContainText(document.note)
  assert.deepEqual(JSON.parse(await readable.innerText()), { ...encoded, document })
  await expect(code).toHaveValue("")
  await page.getByRole("button", { name: "Copy payload", exact: true }).click()

  await expect(page.getByRole("region", { name: "Job payload" }).getByRole("status")).toHaveText(
    "Payload copied."
  )

  assert.deepEqual(JSON.parse(await page.evaluate(() => navigator.clipboard.readText())), {
    ...encoded,
    document
  })

  assert(!requests.slice(beforeUnlock).some((r) => r.method === "POST"))
  assert(!requests.some((r) => (r.url + r.body).includes(document.note)))
  assert(!logs.some((text) => text.includes(document.note)))
  assert.deepEqual(await page.evaluate(() => [localStorage.length, sessionStorage.length]), [0, 0])

  checks.push(
    "PG persisted envelope equals complete locally authenticated/copied payload; wrong code, input cleared, no POST during unlock/copy, note absent in browser request URLs/bodies and console, empty DOM storage"
  )

  stage = "drawer full page relock and focus"
  await page.keyboard.press("Escape")
  await expect(page.getByRole("dialog")).toHaveCount(0)
  await expect(page.getByRole("button", { name: job.id, exact: true })).toBeFocused()
  await page.getByRole("button", { name: job.id, exact: true }).click()
  await expect(readable).toHaveCount(0)
  await page.getByRole("button", { name: "Open full details", exact: true }).click()
  await expect(page.getByRole("heading", { name: "Job details", exact: true })).toBeFocused()
  await expect(readable).toHaveCount(0)
  await code.fill("123")
  await page.getByRole("button", { name: "Unlock locally", exact: true }).click()
  await expect(readable).toContainText(document.note)
  await page.getByRole("button", { name: "Relock", exact: true }).click()
  await expect(readable).toHaveCount(0)
  await page.getByRole("button", { name: "Back to jobs", exact: true }).click()
  await expect(page.getByRole("button", { name: job.id, exact: true })).toBeFocused()

  checks.push(
    "Escape/close and fullpage/back reset volatile plaintext and restore actual opener/heading focus"
  )

  stage = "real live disconnect and recovery"
  await expect(page.locator(".connection-status")).toHaveText("connected")
  const originalSocket = sockets.find((socket) => socketPath(socket) === "/api/changes" && !socket.isClosed())
  assert(originalSocket)
  const socketsBeforeOffline = sockets.length
  await context.setOffline(true)
  await expect(page.locator(".connection-status")).toContainText(/reconnecting|stale/)
  await expect.poll(() => originalSocket.isClosed()).toBe(true)

  await Promise.all([
    page.waitForResponse(
      (response) =>
        response.status() === 200 &&
        new URL(response.url()).pathname === "/api/jobs" &&
        response.request().method() === "GET",
      { timeout: 15_000 }
    ),
    context.setOffline(false)
  ])

  await expect(page.locator(".connection-status")).toHaveText("connected", {
    timeout: 15000
  })

  assert(
    sockets
      .slice(socketsBeforeOffline)
      .some((socket) => socketPath(socket) === "/api/changes" && !socket.isClosed())
  )

  await expect(page.getByRole("button", { name: job.id, exact: true })).toBeVisible()
  checks.push("actual workerd WebSocket disconnect/reconnect restores connected authoritative reads")

  stage = "private ID search and scoped order navigation"
  const search = page.getByLabel("Search by job, order or customer ID")
  const results = page.locator(".results-count")
  const orderJobs = page.getByRole("button", { name: `View all jobs for order ${encoded.order}` })
  await search.fill(job.id)
  await search.press("Enter")
  await expect(results).toHaveText("1 result")
  await page.getByRole("button", { name: job.id, exact: true }).click()
  await orderJobs.click()
  await expect(search).toHaveValue(encoded.order)
  await expect(page.getByRole("button", { name: job.id, exact: true })).toBeVisible()
  await search.fill(document.subject.toLowerCase())
  await search.press("Enter")
  await page.waitForURL((url) => url.searchParams.get("search") === document.subject.toLowerCase())
  await page.getByRole("button", { name: job.id, exact: true }).click()
  await page.getByRole("button", { name: "Open full details", exact: true }).click()
  await orderJobs.click()
  await expect(search).toHaveValue(encoded.order)
  await expect(page.getByRole("button", { name: job.id, exact: true })).toBeVisible()
  await expect(readable).toHaveCount(0)

  checks.push(
    "search by job and customer, exact order from drawer and full page, encrypted payload stays locked"
  )

  stage = "public demo private boundary and read-only mutation rejection"
  const publicStart = requests.length
  const publicSocketStart = sockets.length
  await page.goto(local.origin + "/demo")

  await expect(page.locator("button[data-job-id]").first()).toBeVisible({
    timeout: 45000
  })

  await expect(page.locator(".connection-status")).toHaveText("connected")
  const publicJob = page.locator("button[data-job-id]").first()
  await publicJob.click()
  await expect(page.getByRole("dialog")).toBeVisible()
  await page.keyboard.press("Escape")

  stage = "public failure ranking and advanced filters"
  await page.getByRole("button", { name: /Needs attention/ }).click()
  await page.waitForURL((url) => url.searchParams.get("needsAttention") === "true")
  const top = page.getByRole("group", { name: "Top failures" }).getByRole("button").first()
  const failure = await top.getAttribute("title")
  assert(failure)
  await top.click()
  await page.waitForURL((url) => url.searchParams.get("failure") === failure)
  await expect(page.locator(".failure-cell span").first()).toHaveAttribute("title", failure)
  await page.getByRole("button", { name: "Filters", exact: true }).click()
  await page.getByLabel("Queue", { exact: true }).selectOption("playground-commerce")
  await page.getByLabel("Last failure", { exact: true }).selectOption("card_expired")
  await page.getByLabel("Updated from").fill("2001-01-02")
  await page.getByLabel("Updated through").fill("2001-01-01")
  await page.getByRole("button", { name: "Apply", exact: true }).click()
  await expect(page.getByRole("alert")).toContainText("valid date range")
  await page.getByLabel("Updated through").fill("2099-12-31")
  await page.getByRole("button", { name: "Apply", exact: true }).click()

  await page.waitForURL(
    (url) => url.searchParams.get("failure") === "card_expired" && url.searchParams.has("through")
  )

  await page.reload()
  await expect(page.locator(".failure-cell span").first()).toHaveAttribute("title", "card_expired")
  await expect(page.locator(".queue-cell").first()).toHaveText("Commerce")
  await expect(page.getByRole("group", { name: "Applied filters" })).toContainText("2099-12-31")
  checks.push("public problem ranking, failure and queue selection, reversed dates refused, filtered reload")

  stage = "public mutation rejection"

  const denied = await context.request.post(local.origin + "/api/demo/scenarios", {
    data: {},
    headers: { Origin: local.origin }
  })

  assert.equal(denied.status(), 404)
  assert.deepEqual(await denied.json(), { code: "not-found" })

  const demoRequests = requests.slice(publicStart).flatMap((request) => {
    const path = new URL(request.url).pathname

    return path.startsWith("/api/") ? [{ path, method: request.method }] : []
  })

  for (const path of ["/api/demo", "/api/demo/jobs", "/api/demo/jobs/detail"]) {
    assert(demoRequests.some((request) => request.path === path && request.method === "GET"))
  }

  assert.deepEqual(
    demoRequests.filter(
      (request) =>
        request.method !== "GET" ||
        ![
          "/api/demo",
          "/api/demo/jobs",
          "/api/demo/jobs/detail",
          "/api/demo/jobs/problems",
          "/api/demo/jobs/history",
          "/api/demo/jobs/related",
          "/api/demo/changes"
        ].includes(request.path)
    ),
    []
  )

  const demoSockets = sockets.slice(publicSocketStart).map(socketPath)
  assert(demoSockets.includes("/api/demo/changes"))
  assert(demoSockets.every((path) => path === "/api/demo/changes"))
  assert.deepEqual(errors, [])

  checks.push(
    "real public demo bootstrap/list/detail use only GET demo routes, demo socket only, mutation rejected with concealed 404"
  )

  const browserVersion = browser.version()
  stage = "browser, native host and pool teardown"
  await scope.disposeAsync()

  writeFileSync(
    receipt,
    JSON.stringify({ status: "PASS", checks, browser: browserVersion, postgres: pgVersion }, null, 2)
  )
} catch (error) {
  const describeError = (error: unknown): string =>
    error instanceof SuppressedError
      ? `${describeError(error.suppressed)}\nCleanup: ${describeError(error.error)}`
      : String(error)

  const diagnostic = [cfg.password, cfg.encryptionKey, cfg.fingerprintKey, cfg.cursorKey]
    .filter((secret) => secret.length > 0)
    .reduce((text, secret) => text.replaceAll(secret, "[redacted]"), describeError(error))

  writeFileSync(
    receipt,
    JSON.stringify(
      {
        status: "FAIL",
        stage,
        checks,
        error: diagnostic
      },
      null,
      2
    )
  )

  throw new Error(`Website runtime gate failed at ${stage}: ${diagnostic}`)
}
