import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdir, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { resolve } from "node:path"
import type { Browser } from "@playwright/test"
import { serveDashboard } from "../modernization/DashboardFixture.ts"
import type {} from "./BrowserEntry.js"

// Use the pinned local worker Playwright toolchain.
const require = createRequire(
  resolve(process.env.UI_PLAYWRIGHT_PACKAGE ?? "apps/playground-worker/package.json")
)

const { chromium, expect } = require("@playwright/test") as typeof import("@playwright/test")
const output = resolve(".toolchain/ui-fixes/dx-browser")
await mkdir(output, { recursive: true })
const server = await serveDashboard(output)
const { origin: url, scripts, css } = server
let browser: Browser | undefined
const checks: unknown[] = []
const errors: string[] = []

try {
  browser = await chromium.launch({
    headless: true,
    ...(process.env.UI_CHROMIUM_PATH === undefined ? {} : { executablePath: process.env.UI_CHROMIUM_PATH })
  })

  const page = await browser.newPage({
    permissions: ["clipboard-write", "clipboard-read"]
  })

  page.on("pageerror", (error) => errors.push(error.message))
  await page.goto(`${url}/jobs?poll=1`)
  await page.waitForFunction(() => window.jobsBrowserTest.snapshot().connection === "connected")

  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "hidden"
    })

    window.dispatchEvent(new Event("offline"))
    window.dispatchEvent(new Event("online"))
  })

  const hidden = await page.evaluate(() => ({
    connection: window.jobsBrowserTest.snapshot().connection,
    reads: window.jobsBrowserTest.requests().length
  }))

  await page.waitForTimeout(5500)
  assert.equal(await page.evaluate(() => window.jobsBrowserTest.requests().length), hidden.reads)

  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "visible"
    })

    document.dispatchEvent(new Event("visibilitychange"))
  })

  await page.waitForTimeout(5500)

  const visible = await page.evaluate(() => ({
    connection: window.jobsBrowserTest.snapshot().connection,
    reads: window.jobsBrowserTest.requests().length
  }))

  assert.equal(visible.connection, "connected")
  assert(visible.reads > hidden.reads)

  checks.push({
    id: "DX-1",
    hidden,
    afterVisibleAndTimer: visible,
    expected: "fresh read and connected",
    actual: "fresh read, connected"
  })

  await page.getByRole("button", { name: "Refresh reads", exact: true }).click()
  await page.waitForFunction(() => window.jobsBrowserTest.snapshot().connection === "connected")
  await page.getByRole("button", { name: "demo-job-01", exact: true }).click()
  const link = page.getByText("Identity & execution policy", { exact: true })
  await link.waitFor()
  const summary = await link.elementHandle()
  assert(summary)
  await summary.focus()

  const before = await page.evaluate(() => ({
    active: document.activeElement?.textContent,
    reads: window.jobsBrowserTest.requests().length
  }))

  await page.waitForFunction(
    (reads) => window.jobsBrowserTest.requests().length > reads && !window.jobsBrowserTest.reading(),
    before.reads,
    { timeout: 8000 }
  )

  // Give React its render opportunity after the read, then inspect the same node.
  await page.evaluate(
    () =>
      new Promise<void>((complete) => {
        requestAnimationFrame(() => requestAnimationFrame(() => complete()))
      })
  )

  assert(await summary.evaluate((node) => document.activeElement === node))

  const after = await page.evaluate(() => ({
    activeTag: document.activeElement?.tagName
  }))

  assert.equal(after.activeTag, "SUMMARY")
  await page.keyboard.press("Enter")

  assert(
    await link.evaluate((node) => node.parentElement instanceof HTMLDetailsElement && node.parentElement.open)
  )

  checks.push({
    id: "DX-2",
    before,
    after,
    expected: "focused metadata summary retained after unchanged poll",
    actual: "metadata summary retains focus and keyboard activation"
  })

  await page.goto(`${url}/jobs?poll=1`)
  await page.locator('.connection-status[data-connection="connected"]').waitFor()
  await page.getByRole("button", { name: "demo-job-01", exact: true }).click()
  await link.waitFor()
  await page.getByRole("button", { name: "Close job details", exact: true }).click()
  const refresh = page.getByRole("button", { name: "Refresh reads", exact: true })
  await refresh.focus()
  await page.evaluate(() => window.jobsBrowserTest.reconcile())
  assert(await refresh.evaluate((node) => document.activeElement === node))
  checks.push({ id: "outside-focus", result: "PASS" })
  await page.getByRole("button", { name: "demo-job-01", exact: true }).click()
  await link.waitFor()

  const descriptionsBefore = await page.evaluate(() => {
    const before = window.jobsBrowserTest.descriptions()
    window.jobsBrowserTest.delayDescribe(1500)
    void window.jobsBrowserTest.reconcile()

    return before
  })

  await page.waitForFunction(() => window.jobsBrowserTest.reading())

  await page.evaluate(() => {
    window.jobsBrowserTest.delayDescribe(0)
    window.dispatchEvent(new Event("online"))
    document.dispatchEvent(new Event("visibilitychange"))
  })

  await page.waitForFunction(() => !window.jobsBrowserTest.reading())
  assert.equal(await page.evaluate(() => window.jobsBrowserTest.descriptions()), descriptionsBefore + 1)
  checks.push({ id: "active-read-overlap-guard", result: "PASS" })
  await link.focus()

  await page.evaluate(() => {
    window.jobsBrowserTest.generation()

    return window.jobsBrowserTest.reconcile()
  })

  await expect(link).toHaveCount(0)
  assert.equal(await page.evaluate(() => window.jobsBrowserTest.snapshot().selected), undefined)
  checks.push({ id: "generation-revocation", result: "PASS" })
  await page.goto(`${url}/jobs?poll=1`)
  await page.waitForFunction(() => window.jobsBrowserTest.snapshot().connection === "connected")
  await page.getByRole("button", { name: "demo-job-01", exact: true }).click()
  await link.waitFor()

  await page.evaluate(() => {
    window.jobsBrowserTest.mode("expired")

    return window.jobsBrowserTest.reconcile()
  })

  await expect(link).toHaveCount(0)
  assert.equal(await page.evaluate(() => window.jobsBrowserTest.snapshot().error), "sandbox-expired")
  checks.push({ id: "expiry-revocation", result: "PASS" })
  const readsAtDisposal = await page.evaluate(() => window.jobsBrowserTest.requests().length)
  await page.evaluate(() => window.jobsBrowserTest.dispose())

  await page.evaluate(() => {
    window.dispatchEvent(new Event("online"))
    document.dispatchEvent(new Event("visibilitychange"))
  })

  await page.waitForTimeout(5500)
  assert.equal(await page.evaluate(() => window.jobsBrowserTest.requests().length), readsAtDisposal)
  assert.equal(await page.locator("main").innerText(), "")
  checks.push({ id: "poll-and-event-cleanup", result: "PASS" })
  assert.deepEqual(errors, [])

  const receipt = {
    baseHead: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
    assets: {
      fixture: createHash("sha256").update(scripts["/FixtureEntry.js"]).digest("hex"),
      browser: createHash("sha256").update(scripts["/BrowserEntry.js"]).digest("hex"),
      css: createHash("sha256").update(css).digest("hex")
    },
    browser: browser.version(),
    playwright: require("@playwright/test/package.json").version,
    checks
  }

  await writeFile(resolve(output, "dx-browser-result.json"), JSON.stringify(receipt, null, 2) + "\n")
  console.log(JSON.stringify(receipt, null, 2))
} finally {
  try {
    await browser?.close()
  } finally {
    await server.close()
  }
}
