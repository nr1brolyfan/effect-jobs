import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import * as Fixtures from "@effect-jobs/playground-contracts/Fixtures"
import { expect, type Browser, type Page } from "@playwright/test"
import { afterAll, beforeAll, test } from "vitest"
import type {} from "../ui/BrowserEntry.js"
import { launch, serveFixture } from "./FixtureServer.js"

let browser: Browser
let server: Awaited<ReturnType<typeof serveFixture>>

beforeAll(async () => {
  server = await serveFixture("apps/website/tests/ui/BrowserEntry.ts", "jobs")

  try {
    browser = await launch()
  } catch (error) {
    await server.close()
    throw error
  }
})

afterAll(async () => {
  try {
    await browser?.close()
  } finally {
    await server?.close()
  }
})

const connected = (page: Page) =>
  expect(page.locator('.connection-status[data-connection="connected"]')).toBeVisible()

const rows = (page: Page) => page.locator(".job-list tr")

// The component fixture uses row IDs as cursors. The built-client HTTP test
// below separately checks that the browser treats server cursors as opaque.
test("default page size is 20; current page and filtered rows survive reconciliation", async () => {
  const page = await browser.newPage()
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))

  try {
    await page.goto(server.origin + "/jobs")
    await connected(page)
    await expect(rows(page)).toHaveCount(20)
    await expect(page.getByRole("button", { name: "demo-job-01", exact: true })).toBeVisible()
    await expect(page.getByRole("button", { name: "demo-job-20", exact: true })).toBeVisible()
    await expect(page.getByRole("button", { name: "demo-job-21", exact: true })).toHaveCount(0)
    await page.getByRole("button", { name: "Next page", exact: true }).click()
    await connected(page)
    await expect(rows(page)).toHaveCount(20)
    await expect(rows(page).first().locator("button[data-job-id]")).toHaveText("demo-job-21")
    const cursor = await page.evaluate(() => window.jobsBrowserTest.snapshot().cursor)

    await page.evaluate(() => {
      window.jobsBrowserTest.update()

      return window.jobsBrowserTest.reconcile()
    })

    await expect(rows(page).first()).toContainText("Completed")
    assert.equal(await page.evaluate(() => window.jobsBrowserTest.snapshot().cursor), cursor)
    await page.evaluate(() => window.jobsBrowserTest.mode("invalid-cursor"))
    await page.evaluate(() => window.jobsBrowserTest.reconcile())
    await expect(page.locator(".connection-status")).toContainText("invalid-request")
    assert.equal(await page.evaluate(() => window.jobsBrowserTest.snapshot().cursor), cursor)
    await page.evaluate(() => window.jobsBrowserTest.mode("normal"))
    await page.getByRole("button", { name: "First page", exact: true }).click()
    await connected(page)
    await page.getByRole("tab", { name: /^Dead/ }).click()
    await connected(page)
    await expect(rows(page)).toHaveCount(8)
    await page.evaluate(() => window.jobsBrowserTest.mode("error"))
    await page.evaluate(() => window.jobsBrowserTest.reconcile())
    await expect(page.locator(".connection-status")).toContainText("unavailable")
    await expect(rows(page)).toHaveCount(8)
    assert.deepEqual(errors, [])
  } finally {
    await page.close()
  }
})

test("the built client sends the exact opaque server cursor on next page and refresh", async () => {
  const script = await readFile("apps/playground/dist/Client.js")
  const css = await readFile("apps/playground/dist/Jobs.css")

  const items = Array.from({ length: 21 }, (_, index) => ({
    ...Fixtures.page.items[0]!,
    jobId: `demo-job-${String(index + 1).padStart(2, "0")}`
  }))

  const cursor = "fixture-v1.eyJrIjoiMjAifQ.signature"
  const sandbox = { ...Fixtures.sandbox, expiresAt: Date.now() + 120_000 }
  const page = await browser.newPage()
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))

  const expectCursorRead = async (button: string) => {
    const [response] = await Promise.all([
      // Initial reconciliation may still return page one during click actionability.
      page.waitForResponse(
        (response) => {
          const url = new URL(response.url())

          return url.pathname === "/api/demo/jobs" && url.searchParams.has("cursor")
        },
        { timeout: 4_000 }
      ),
      page.getByRole("button", { name: button, exact: true }).click()
    ])

    assert.deepEqual(new URL(response.url()).searchParams.getAll("cursor"), [cursor], button)
    assert.equal(response.status(), 200, button)
  }

  try {
    // Keep this HTTP fixture connected so a failed real socket cannot trigger
    // reconnect reads. The response deadline is shorter than the periodic poll.
    await page.routeWebSocket("ws://cursor.fixture/api/demo/changes", (socket) => {
      socket.send(JSON.stringify({ kind: "ready", sandbox: sandbox.ref, reason: "reconcile", sequence: 1 }))
    })

    await page.route("http://cursor.fixture/**", async (route) => {
      const url = new URL(route.request().url())

      if (url.pathname === "/demo") {
        return route.fulfill({
          contentType: "text/html",
          body: '<!doctype html><link rel="stylesheet" href="/Jobs.css"><main id="jobs"></main><script type="module" src="/Client.js"></script>'
        })
      }

      if (url.pathname === "/Client.js") {
        return route.fulfill({ contentType: "text/javascript", body: script })
      }

      if (url.pathname === "/Jobs.css") {
        return route.fulfill({ contentType: "text/css", body: css })
      }

      if (url.pathname === "/api/demo") {
        return route.fulfill({ json: sandbox })
      }

      if (url.pathname === "/api/demo/jobs") {
        const requested = url.searchParams.get("cursor")

        if (url.searchParams.get("limit") !== "20" || (requested !== null && requested !== cursor)) {
          return route.fulfill({ status: 400, json: { code: "invalid-request" } })
        }

        return route.fulfill({
          json: {
            ...Fixtures.page,
            sandbox: sandbox.ref,
            items: requested === null ? items.slice(0, 20) : items.slice(20),
            nextCursor: requested === null ? cursor : null,
            filteredTotal: items.length,
            stats: {
              ...Fixtures.page.stats,
              total: items.length,
              Completed: items.length
            }
          }
        })
      }

      return route.fulfill({ status: 404 })
    })

    await page.goto("http://cursor.fixture/demo")
    await connected(page)
    await expect(rows(page)).toHaveCount(20)
    await expect(rows(page).last()).toContainText(items[19]!.jobId)
    await expectCursorRead("Next page")
    await expect(rows(page)).toHaveCount(1)
    await expect(rows(page).first()).toContainText(items[20]!.jobId)
    await expectCursorRead("Refresh reads")
    await expect(rows(page).first()).toContainText(items[20]!.jobId)
    assert.deepEqual(errors, [])
  } finally {
    await page.close()
  }
})

test("unknown command outcome and absent receipt never replay the write", async () => {
  const page = await browser.newPage()

  try {
    await page.goto(server.origin + "/jobs?commands=1")
    await connected(page)
    await page.getByRole("button", { name: "Create jobs", exact: true }).click()
    await page.getByLabel("Execution scenario").selectOption("unknown-outcome")
    await page.getByLabel("Jobs (1–10)").fill("2")
    await page.getByRole("button", { name: "Run scenario", exact: true }).click()
    const status = page.getByRole("region", { name: "Command status" })
    await expect(status).toContainText("Outcome unknown. Do not replay")
    await expect(page.getByRole("button", { name: "Run scenario", exact: true })).toBeDisabled()
    await expect(page.getByRole("button", { name: "Reset my sandbox", exact: true })).toBeDisabled()
    await page.getByRole("button", { name: "Create jobs", exact: true }).click()
    await expect(page.getByRole("region", { name: "Scenario launcher" })).toBeHidden()
    const requestId = await page.evaluate(() => window.jobsBrowserTest.snapshot().pending?.request.requestId)
    assert(requestId)
    await expect(status).toContainText(requestId)
    await status.getByRole("button", { name: "Check exact request receipt", exact: true }).click()
    await expect(status).toContainText("Absence does not authorize replay")

    await page.evaluate(() => {
      window.dispatchEvent(new Event("online"))
      document.dispatchEvent(new Event("visibilitychange"))
    })

    await page.evaluate(() => window.jobsBrowserTest.reconcile())
    assert.equal(await page.evaluate(() => window.jobsBrowserTest.runs()), 1)
    await expect(status).toContainText(requestId)
    await page.getByRole("button", { name: "Create jobs", exact: true }).click()
    await expect(page.getByRole("button", { name: "Run scenario", exact: true })).toBeDisabled()
  } finally {
    await page.close()
  }
})

test("visible polling refreshes; disposal stops reads and events beyond the next poll", async () => {
  const page = await browser.newPage()

  try {
    await page.goto(server.origin + "/jobs?poll=1")
    await connected(page)
    const initial = await page.evaluate(() => window.jobsBrowserTest.requests().length)

    await expect
      .poll(() => page.evaluate(() => window.jobsBrowserTest.requests().length), {
        timeout: 8_000
      })
      .toBeGreaterThan(initial)

    await page.evaluate(() => window.jobsBrowserTest.dispose())
    await expect(page.locator("main")).toBeEmpty()

    const disposed = await page.evaluate(() => ({
      reads: window.jobsBrowserTest.requests().length,
      descriptions: window.jobsBrowserTest.descriptions(),
      runs: window.jobsBrowserTest.runs()
    }))

    await page.evaluate(() => {
      window.dispatchEvent(new Event("online"))
      window.dispatchEvent(new Event("offline"))
      document.dispatchEvent(new Event("visibilitychange"))
    })

    // Observation window deliberately exceeds the production five-second poll.
    // The runtime owner's TestClock tests cover scheduler internals separately.
    await page.waitForTimeout(5_500)

    assert.deepEqual(
      await page.evaluate(() => ({
        reads: window.jobsBrowserTest.requests().length,
        descriptions: window.jobsBrowserTest.descriptions(),
        runs: window.jobsBrowserTest.runs()
      })),
      disposed
    )

    await expect(page.locator("main")).toBeEmpty()
  } finally {
    await page.close()
  }
})

test("Escape/Close restore row focus; eviction uses the safe list fallback", async () => {
  const page = await browser.newPage()

  try {
    await page.goto(server.origin + "/jobs")
    await connected(page)
    const row = page.getByRole("button", { name: "demo-job-02", exact: true })
    await row.click()
    await expect(page.getByRole("button", { name: "Close job details", exact: true })).toBeFocused()
    await page.keyboard.press("Escape")
    await expect(row).toBeFocused()
    await row.click()
    await page.getByRole("button", { name: "Close job details", exact: true }).click()
    await expect(row).toBeFocused()
    await row.click()
    await page.evaluate(() => window.jobsBrowserTest.next())
    await expect(row).toHaveCount(0)
    await page.keyboard.press("Escape")
    await expect(page.getByRole("dialog")).toHaveCount(0)

    await expect(
      page.getByRole("region", { name: "Jobs list", exact: true }).getByRole("tab", { name: /^All jobs/ })
    ).toBeFocused()
  } finally {
    await page.close()
  }
})
