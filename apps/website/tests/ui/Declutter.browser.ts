import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { readFileSync, mkdirSync, writeFileSync } from "node:fs"
import type { IncomingMessage, ServerResponse } from "node:http"
import { createServer } from "node:http"
import { createRequire } from "node:module"
import { resolve } from "node:path"
import * as F from "../../../../packages/playground-contracts/dist/Fixtures.js"
import type {} from "../modernization/BrowserObservations.js"
// Browser FFI against the production bundle with controlled scoped HTTP/WS data.
const require = createRequire(resolve("apps/playground-worker/package.json"))
const { chromium, expect } = require("@playwright/test") as typeof import("@playwright/test")

const { WebSocketServer } = (await import(
  new URL("../modernization/WebSocketFixture.ts", import.meta.url).href
)) as typeof import("../modernization/WebSocketFixture.js")

const baseline = process.argv.includes("--before")

const output =
  process.env.DECLUTTER_OUTPUT_DIRECTORY ?? `.toolchain/declutter/${baseline ? "before" : "after"}`

const buildDirectory = process.env.DECLUTTER_BUILD_DIRECTORY ?? "apps/playground/dist"
mkdirSync(output, { recursive: true })
const script = readFileSync(resolve(buildDirectory, "Client.js"))
const css = readFileSync(resolve(buildDirectory, "Jobs.css"))

const sandbox = {
  ...F.sandbox,
  expiresAt: Date.now() + 3600000,
  capabilities: Object.fromEntries(Object.keys(F.sandbox.capabilities).map((k) => [k, true]))
}

const states = ["Completed", "Active", "Pending", "RetryScheduled", "Dead", "Isolated", "Cancelled"]

const jobs = Array.from({ length: 77 }, (_, n) => ({
  ...F.page.items[0],
  jobId: `synthetic-job-${String(n).padStart(3, "0")}`,
  state: states[n % 7]!,
  completedAt: ["Completed", "Dead", "Cancelled"].includes(states[n % 7]!)
    ? F.page.items[0]!.completedAt
    : null,
  catalog: {
    ...F.page.items[0]!.catalog,
    name: n % 2 ? "playground.welcome-email" : "playground.catalog-sync"
  },
  availableAt: Date.now() - 60000
}))

const stats = () => ({
  ...F.page.stats,
  total: jobs.length,
  ...Object.fromEntries(states.map((s) => [s, jobs.filter((j) => j.state === s).length]))
})

let delay = 0,
  fail = false

const requests: Array<Record<string, string>> = [],
  errors: string[] = [],
  checks: string[] = [],
  heights: Record<number, { height: number; tableY: number; overflow: boolean; headingHeight: number }> = {},
  mobileTabs: Record<number, unknown> = {}

const serve = async (req: IncomingMessage, res: ServerResponse) => {
  const url = new URL(req.url ?? "/", "http://localhost")

  if (url.pathname === "/Client.js" || url.pathname === "/Jobs.css") {
    res.setHeader("Content-Type", url.pathname.endsWith("js") ? "text/javascript" : "text/css")

    return res.end(url.pathname.endsWith("js") ? script : css)
  }

  if (url.pathname === "/jobs" || url.pathname.startsWith("/jobs/")) {
    res.setHeader("Content-Type", "text/html")

    return res.end(
      '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Dashboard qualification</title><link rel="stylesheet" href="/Jobs.css"></head><body><main id="jobs"></main><script type="module" src="/Client.js"></script></body></html>'
    )
  }

  res.setHeader("Content-Type", "application/json")

  if (url.pathname === "/api/sandbox" || url.pathname === "/api/sandbox/issue") {
    return res.end(JSON.stringify(sandbox))
  }

  const problems = url.pathname === "/api/jobs/problems"

  if (url.pathname === "/api/jobs" || problems) {
    const q = Object.fromEntries(url.searchParams)
    requests.push({ ...q, path: url.pathname })

    const filtered = jobs.filter(
      (j) =>
        (!q.state || j.state === q.state) &&
        (!q.name || j.catalog.name === q.name) &&
        (!problems || j.state === "Dead")
    )

    const offset = Number(q.cursor ?? 0),
      limit = Number(q.limit)

    const data = {
      ...F.page,
      sandbox: sandbox.ref,
      stats: stats(),
      filteredTotal: filtered.length,
      items: filtered.slice(offset, offset + limit).map((job) =>
        problems
          ? {
              representative: job,
              problem: {
                rootJobId: job.jobId,
                state: "Open",
                version: 0,
                updatedAt: job.updatedAt,
                activeSuccessorJobId: null,
                outcomeKnowledge: "KnownFailure",
                resolution: null
              }
            }
          : job
      ),
      nextCursor: offset + limit < filtered.length ? String(offset + limit) : null
    }

    const failed = fail
    await new Promise((r) => setTimeout(r, delay))

    return res.writeHead(failed ? 503 : 200).end(JSON.stringify(failed ? { code: "unavailable" } : data))
  }

  if (url.pathname === "/api/jobs/detail") {
    return res.end(
      JSON.stringify({
        ...F.detail,
        sandbox: sandbox.ref,
        job: jobs.find((j) => j.jobId === url.searchParams.get("jobId"))
      })
    )
  }

  res.writeHead(404).end('{"code":"not-found"}')
}

const server = createServer((request, response) => {
  serve(request, response).catch((error) => response.destroy(error))
})

const signals = new WebSocketServer({ server })
let sequence = 1

const signal = (kind: string) => {
  for (const socket of signals.clients) {
    socket.send(
      JSON.stringify({
        kind,
        sandbox: sandbox.ref,
        reason: "reconcile",
        sequence: sequence++
      })
    )
  }
}

signals.on("connection", () => signal("ready"))
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
let browser: import("@playwright/test").Browser | undefined

try {
  browser = await chromium.launch({ headless: true })
  const page = await browser.newPage()
  page.setDefaultTimeout(6000)
  page.on("pageerror", (e) => errors.push(e.message))
  const origin = `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}`
  await page.goto(`${origin}/jobs`)
  await expect(page.locator(".job-list tr")).toHaveCount(20)
  await expect(page.locator(".connection-status")).toHaveAttribute("data-connection", "connected")

  for (const width of [1440, 1280, 1024, 320, 390]) {
    await page.setViewportSize({ width, height: width === 1280 ? 720 : 844 })
    await page.evaluate(() => window.scrollTo(0, 0))

    if (!baseline) {
      const visible = await page
        .locator(".job-list tr")
        .evaluateAll((rows) => rows.filter((row) => row.getBoundingClientRect().bottom <= innerHeight).length)

      assert(visible >= (width === 1280 ? 4 : 1), `Only ${visible} full rows at ${width}px`)
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    }

    await page.locator(".state-tabs").scrollIntoViewIfNeeded()
    await page.screenshot({ path: `${output}/${width}.png`, fullPage: true })
    await page.locator(".state-tabs").screenshot({ path: `${output}/${width}-tabs.png` })

    heights[width] = await page.evaluate(() => ({
      height: document.documentElement.scrollHeight,
      tableY: document.querySelector(".jobs-table")!.getBoundingClientRect().top + scrollY,
      overflow: document.documentElement.scrollWidth > innerWidth,
      headingHeight: document.querySelector(".panel-heading")!.getBoundingClientRect().height
    }))
  }

  if (!baseline) {
    const result = page.locator(".results-count")
    await expect(result).toHaveText("77 results")
    await expect(page.getByLabel("State", { exact: true })).toHaveCount(0)
    await expect(page.locator(".results-status, .dashboard-footer")).toHaveCount(0)

    assert(
      !/ready-made|Source:|No lifetime quota|Every job, every state|Simulate failures/.test(
        await page.locator("body").innerText()
      )
    )

    const select = async (s: string) => {
      await page
        .getByRole("tab", {
          name: new RegExp(`^${s === "RetryScheduled" ? "Retry scheduled" : s === "all" ? "All jobs" : s}\\b`)
        })
        .click()

      await expect(result).toHaveText(s === "all" ? "77 results" : "11 results")
      await expect.poll(() => requests.at(-1)?.state ?? "all").toBe(s)

      if (s !== "all") {
        assert(
          (await page.locator(".job-list tr td:nth-child(3)").allTextContents()).every(
            (t) => t === (s === "RetryScheduled" ? "Retry scheduled" : s)
          )
        )
      }
    }

    for (const s of states) {
      await select(s)
    }

    // Assert actual layout and scrolling: a wrapped fourth row can also receive End.
    const list = page.getByRole("tablist", { name: "Job states" })

    const geometry = await list.evaluate((el) => ({
      wrap: getComputedStyle(el).flexWrap,
      clientWidth: el.clientWidth,
      scrollWidth: el.scrollWidth,
      height: el.getBoundingClientRect().height,
      tops: [...el.querySelectorAll('[role="tab"]')].map((tab) => tab.getBoundingClientRect().top)
    }))

    console.log(JSON.stringify({ mobileGeometry: geometry }))
    assert.equal(geometry.tops.length, 8)

    assert(
      geometry.tops.every((top) => Math.abs(top - geometry.tops[0]!) < 0.5),
      "all eight mobile tabs must occupy one row"
    )

    assert.equal(geometry.wrap, "nowrap")
    assert(geometry.scrollWidth > geometry.clientWidth, "mobile tabs must overflow horizontally")
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    await select("all")
    const all = page.getByRole("tab", { name: /^All jobs/ })
    const cancelled = page.getByRole("tab", { name: /^Cancelled/ })
    await all.focus()

    await list.evaluate((el) => {
      el.scrollLeft = 0
    })

    const prior = requests.length
    const urlBeforeFocus = page.url()
    await page.keyboard.press("End")
    await expect(cancelled).toBeFocused()
    await expect.poll(() => list.evaluate((el) => el.scrollLeft)).toBeGreaterThan(0)

    const end = await list.evaluate((el) => {
      const bounds = el.getBoundingClientRect()
      const target = el.querySelector('[role="tab"]:last-child')!.getBoundingClientRect()

      return {
        scrollLeft: el.scrollLeft,
        visible: target.left >= bounds.left - 0.5 && target.right <= bounds.right + 0.5
      }
    })

    assert(end.visible, "End must reveal Cancelled inside the scrolling list")
    assert.equal(requests.length, prior)
    assert.equal(page.url(), urlBeforeFocus)
    await expect(all).toHaveAttribute("aria-selected", "true")
    await expect(result).toHaveText("77 results")
    await page.keyboard.press("Enter")
    await expect(cancelled).toHaveAttribute("aria-selected", "true")
    await expect(result).toHaveText("11 results")
    await expect.poll(() => requests.at(-1)?.state).toBe("Cancelled")
    assert.equal(new URL(page.url()).searchParams.get("state"), "Cancelled")
    const priorHome = requests.length
    const cancelledUrl = page.url()
    await page.keyboard.press("Home")
    await expect(all).toBeFocused()
    await expect.poll(() => list.evaluate((el) => el.scrollLeft)).toBeLessThan(end.scrollLeft)
    assert.equal(requests.length, priorHome)
    assert.equal(page.url(), cancelledUrl)
    await expect(cancelled).toHaveAttribute("aria-selected", "true")
    await page.keyboard.press("Enter")
    await expect(all).toHaveAttribute("aria-selected", "true")
    await expect(result).toHaveText("77 results")
    await expect.poll(() => requests.at(-1)?.state).toBe(undefined)
    assert.equal(new URL(page.url()).searchParams.get("state"), null)

    Object.assign(mobileTabs, {
      geometry,
      end,
      homeScrollLeft: await list.evaluate((el) => el.scrollLeft)
    })

    await select("Isolated")
    await select("all")
    await expect(page.locator(".filter-bar, form[aria-label='Job filters']")).toHaveCount(0)

    for (const label of [
      "Kind (exact)",
      "Search job ID on this page",
      "Due Pending on this page (browser clock)"
    ]) {
      await expect(page.getByLabel(label, { exact: true })).toHaveCount(0)
    }

    await expect(page.getByRole("button", { name: "Apply filters", exact: true })).toHaveCount(0)
    // Legacy links cannot silently constrain rows. Preserve the state tab parameter.
    await page.goto(`${origin}/jobs?state=Dead&name=unknown.kind&due=true`)
    await expect(result).toHaveText("11 results")
    await expect(page.getByRole("tab", { name: /^Dead/ })).toHaveAttribute("aria-selected", "true")
    assert.equal(new URL(page.url()).searchParams.get("name"), null)
    assert.equal(new URL(page.url()).searchParams.get("due"), null)
    assert.equal(new URL(page.url()).searchParams.get("state"), "Dead")
    await select("Dead")
    await select("all")
    assert(requests.every((q) => !Object.hasOwn(q, "name") && !Object.hasOwn(q, "due")))

    const catalog = page.getByLabel("Job type", { exact: true })
    await catalog.selectOption("playground.welcome-email")
    await expect(result).toHaveText("38 results")
    await expect.poll(() => new URL(page.url()).searchParams.get("catalog")).toBe("playground.welcome-email")
    await page.reload()
    await expect(catalog).toHaveValue("playground.welcome-email")
    await expect(result).toHaveText("38 results")
    assert.equal(requests.at(-1)?.name, "playground.welcome-email")
    const lookup = page.getByLabel("Search by job, order or customer ID")
    await lookup.fill("synthetic-job-075")
    await page.getByRole("button", { name: "Open by job ID" }).click()

    await expect(page.getByRole("region", { name: "Job details", exact: true })).toContainText(
      "synthetic-job-075"
    )

    await page.getByRole("button", { name: "Back to jobs" }).click()
    await expect(result).toHaveText("38 results")
    await page.getByRole("button", { name: /Needs attention/ }).click()
    await expect(result).toHaveText("11 results")
    assert.equal(requests.at(-1)?.needsAttention, "true")
    await expect(catalog).toHaveValue("")
    await page.getByRole("button", { name: "Clear filters" }).click()
    await expect(result).toHaveText("77 results")

    checks.push(
      "catalog reload, direct lookup beyond the page, global attention shortcut, legacy URL normalization and keyboard tabs"
    )

    await page.setViewportSize({ width: 1440, height: 1000 })
    fail = true
    await page.getByRole("button", { name: "Next page", exact: true }).click()
    await expect(result).toHaveText("Results unavailable")
    await expect(page.locator(".job-id").first()).toHaveText("synthetic-job-000")
    assert.equal(requests.at(-1)?.cursor, "20")
    fail = false
    delay = 650
    await page.getByRole("button", { name: "Next page", exact: true }).click()
    await expect(result).toHaveText("Loading…")
    await expect(page.locator(".job-list tr")).toHaveCount(20)
    await expect(result).toHaveText("77 results")
    assert.equal(requests.at(-1)?.cursor, "20")
    assert.equal(await page.locator(".job-id").first().textContent(), "synthetic-job-020")
    await page.getByRole("button", { name: "Previous page", exact: true }).click()
    await expect(result).toHaveText("77 results")
    delay = 0
    await page.getByLabel("Rows per page", { exact: true }).selectOption("50")
    await expect(page.locator(".job-list tr")).toHaveCount(50)
    await expect(result).toHaveText("77 results")
    await page.getByRole("button", { name: "Next page", exact: true }).click()
    await expect(page.locator(".job-list tr")).toHaveCount(27)
    await expect(result).toHaveText("77 results")
    await page.getByRole("button", { name: "Previous page", exact: true }).click()
    await expect(page.locator(".job-list tr")).toHaveCount(50)
    // A background invalidation keeps stable rows, count, focus and mounted table.
    await page.getByLabel("Rows per page", { exact: true }).focus()

    await page.evaluate(() => {
      window.table = document.querySelector(".jobs-table")
      window.listChurn = []

      window.observer = new MutationObserver(() =>
        window.listChurn.push(document.querySelector(".results-count")!.textContent)
      )

      window.observer.observe(document.querySelector(".jobs-panel")!, {
        subtree: true,
        characterData: true,
        childList: true
      })
    })

    delay = 100
    const before = requests.length
    signal("invalidate")
    await expect.poll(() => requests.length).toBeGreaterThan(before)
    await page.waitForTimeout(200)

    assert(
      (
        await page.evaluate(() => {
          window.observer.disconnect()

          return window.listChurn
        })
      ).every((t) => t === "77 results")
    )

    assert(await page.evaluate(() => window.table === document.querySelector(".jobs-table")))
    await expect(page.getByLabel("Rows per page", { exact: true })).toBeFocused()
    jobs.pop()
    signal("invalidate")
    await expect(result).toHaveText("76 results")
    delay = 650
    fail = true
    await page.getByRole("tab", { name: /^Dead/ }).click()
    await expect(result).toHaveText("Loading…")
    await expect(result).toHaveText("Results unavailable")
    await expect(page.getByRole("button", { name: "Next page", exact: true })).toBeDisabled()
    fail = false
    delay = 0
    await page.getByRole("button", { name: "Refresh reads", exact: true }).click()
    await expect(result).toHaveText("11 results")
    const table = page.locator(".jobs-panel")
    const listWidth = (await table.boundingBox())!.width
    const id = await page.locator(".job-id").first().textContent()

    const failDetails = (times: number) =>
      page.route(
        "**/api/jobs/detail?*",
        (route) => route.fulfill({ status: 503, json: { code: "unavailable" } }),
        { times }
      )

    const selected = page.getByRole("button", { name: id!, exact: true })
    await failDetails(2)
    await selected.click()
    await expect(page.getByRole("alert")).toContainText("Could not load job details")
    await page.keyboard.press("Escape")
    await expect(selected).toBeFocused()
    await expect(selected).toHaveAttribute("aria-pressed", "false")
    await selected.click()
    await expect(page.getByRole("alert")).toContainText("Could not load job details")
    await expect(result).toHaveText("11 results")
    await page.getByRole("button", { name: "Retry details" }).click()
    const drawer = page.getByRole("dialog", { name: "Quick job details" })
    await expect(drawer).toBeVisible()
    const timestamp = drawer.getByRole("button", { name: /^Available: .*Show exact/ })
    await timestamp.click()
    const popover = page.getByRole("dialog", { name: "Available", exact: true })
    await expect(popover.getByText("ISO 8601 · UTC")).toBeVisible()
    const drawerElement = await drawer.elementHandle()
    assert(drawerElement)
    const selectedWidth = (await table.boundingBox())!.width

    await expect
      .poll(async () => ({
        ...(await popover.evaluate((popup, owner) => {
          const bounds = popup.getBoundingClientRect()
          const x = bounds.left + bounds.width / 2
          const y = bounds.top + bounds.height / 2
          const ownerBounds = owner.getBoundingClientRect()

          return {
            popupHit: popup.contains(document.elementFromPoint(x, y)),
            overlapsDrawer:
              x >= ownerBounds.left && x < ownerBounds.right && y >= ownerBounds.top && y < ownerBounds.bottom
          }
        }, drawerElement)),
        selectedWidth
      }))
      .toEqual({ popupHit: true, overlapsDrawer: true, selectedWidth: listWidth })

    await page.keyboard.press("Escape")
    await expect(popover).toHaveCount(0)
    await expect(timestamp).toBeFocused()
    await expect(drawer).toBeVisible()

    checks.push(
      "timestamp popup wins hit testing over the open drawer; drawer selection keeps the desktop list width"
    )

    await failDetails(1)
    await page.getByRole("button", { name: "Open full details", exact: true }).click()
    await expect(page.getByRole("alert")).toContainText("Could not load job details")
    await expect(drawer).toHaveCount(0)
    await expect(page.getByRole("button", { name: /^Available: .*Show exact/ })).toHaveCount(0)
    await page.getByRole("button", { name: "Retry details" }).click()
    await expect(page.getByRole("heading", { name: "Job details", exact: true })).toBeFocused()

    checks.push(
      "failed detail reads clear stale content and allow close or retry with focus restoration on both surfaces"
    )

    await page.goBack()
    await expect(result).toHaveText("11 results")
    await expect(page.getByRole("tab", { name: /^Dead/ })).toHaveAttribute("aria-selected", "true")
    assert.equal(new URL(page.url()).searchParams.get("state"), "Dead")

    if (await page.getByRole("button", { name: "Close job details", exact: true }).count()) {
      await page.getByRole("button", { name: "Close job details", exact: true }).click()
    }

    await page.getByRole("tab", { name: /^All jobs/ }).click()
    await expect(result).toHaveText("76 results")
    await expect.poll(() => new URL(page.url()).searchParams.get("state")).toBe(null)
    // Return to a genuinely different cursor page after clearing the status tab.
    await page.getByLabel("Rows per page", { exact: true }).selectOption("20")
    await expect(page.locator(".job-list tr")).toHaveCount(20)
    await page.getByRole("button", { name: "Next page", exact: true }).click()
    const opener = page.getByRole("button", { name: "synthetic-job-020", exact: true })
    await expect(opener).toBeVisible()

    // An older same-URL entry has no cursor anchor of its own.
    await page.evaluate(() => {
      history.pushState(null, "", location.href)
      scrollTo(0, 300)
    })

    await opener.click()
    await expect(drawer).toBeVisible()
    const savedScroll = await page.evaluate(() => scrollY)
    assert(savedScroll > 0)
    await page.getByRole("button", { name: "Open full details", exact: true }).click()
    await expect(page.getByRole("heading", { name: "Job details", exact: true })).toBeVisible()
    await page.goBack()
    await expect(page.getByRole("tab", { name: /^All jobs/ })).toHaveAttribute("aria-selected", "true")
    await expect(result).toHaveText("76 results")
    await expect(opener).toBeFocused()
    await expect.poll(() => page.evaluate(() => scrollY)).toBe(savedScroll)
    await expect.poll(() => requests.at(-1)?.cursor).toBe("20")
    await page.goForward()
    await expect(page.getByRole("heading", { name: "Job details", exact: true })).toBeVisible()
    await page.getByRole("button", { name: "Back to jobs", exact: true }).click()
    await expect(opener).toBeFocused()
    assert.equal(new URL(page.url()).searchParams.get("view"), "jobs")
    assert.equal(new URL(page.url()).searchParams.has("cursor"), false)
    assert.equal(await page.evaluate(() => history.state), null)
    await page.goBack()
    await expect(page.locator(".job-id").first()).toHaveText("synthetic-job-000")
    await expect.poll(() => requests.at(-1)?.cursor).toBe(undefined)
    await page.getByRole("button", { name: "Create jobs", exact: true }).click()
    await expect(page.getByLabel("Execution scenario", { exact: true })).toBeFocused()
    await expect(page.getByRole("button", { name: "Run scenario", exact: true })).toBeEnabled()
    let confirmation = ""

    page.once("dialog", async (d) => {
      confirmation = d.message()
      await d.dismiss()
    })

    await page.getByRole("button", { name: "Reset my sandbox", exact: true }).click()
    assert.match(confirmation, /Running jobs are not cancelled/)

    checks.push(
      "20/50 rows; next/previous; loading and failed query honesty; live total update; stable background DOM/focus; Back and Forward/Close restore cursor page, focus and scroll; unrelated same-URL Back uses the first page; All clears status; create/reset safety"
    )

    const resolution = page.getByLabel("Resolution", { exact: true })

    for (const [option, key, value] of [
      ["Open", "resolution", "Open"],
      ["attention", "needsAttention", "true"]
    ] as const) {
      await resolution.selectOption(option)
      await expect(result).toHaveText("11 results")
      await expect.poll(() => new URL(page.url()).searchParams.get(key)).toBe(value)
      const beforeReload = requests.length
      await page.reload()
      await expect(resolution).toHaveValue(option)
      await expect(result).toHaveText("11 results")
      assert(requests.slice(beforeReload).length > 0)

      assert(
        requests
          .slice(beforeReload)
          .every(
            (query) =>
              query.path === "/api/jobs/problems" && query[key] === value && query.cursor === undefined
          )
      )
    }

    await page.goto(`${origin}/jobs?resolution=Open&resolution=Open&needsAttention=false`)
    await expect(resolution).toHaveValue("all")
    await expect(result).toHaveText("76 results")
    assert.equal(requests.at(-1)?.path, "/api/jobs")

    await page.goto(`${origin}/jobs?resolution=Open&needsAttention=true`)
    await expect(resolution).toHaveValue("Open")
    await expect(result).toHaveText("11 results")
    assert.equal(requests.at(-1)?.resolution, "Open")
    assert.equal(requests.at(-1)?.needsAttention, undefined)

    checks.push(
      "generated resolution and needs-attention URLs hydrate the problems API on reload; repeated or invalid values use executions"
    )

    for (const width of [1440, 1024, 390]) {
      assert(!heights[width]!.overflow)
    }
  }

  assert.deepEqual(errors, [])

  writeFileSync(
    `${output}/receipt.json`,
    JSON.stringify(
      {
        result: "PASS",
        baseline,
        heights,
        mobileTabs,
        checks,
        requests,
        errors,
        browser: browser.version(),
        hashes: {
          script: createHash("sha256").update(script).digest("hex"),
          css: createHash("sha256").update(css).digest("hex")
        }
      },
      null,
      2
    )
  )

  console.log(JSON.stringify({ result: "PASS", baseline, heights, checks }))
} finally {
  await browser?.close()

  for (const socket of signals.clients) {
    socket.terminate()
  }

  await new Promise((r) => signals.close(r))
  await new Promise((r) => server.close(r))
}
