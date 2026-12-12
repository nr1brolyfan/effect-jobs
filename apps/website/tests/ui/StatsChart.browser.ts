import assert from "node:assert/strict"
import { createServer } from "node:http"
import { readFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { resolve } from "node:path"
// Finite browser regression over the real compiled UI fixture; HTTP/Playwright are test FFI.

declare global {
  interface Window {
    chartGeometry: Set<string>
  }
}
const fixture = resolve(process.env.STATS_CHART_BROWSER_FIXTURE ?? ".")
const require = createRequire(resolve(fixture, "apps/playground-worker/package.json"))
const { chromium, expect } =
  require("@playwright/test") as typeof import("@playwright/test")
const { buildFixture } = (await import(
  new URL("../modernization/FixtureServer.ts", import.meta.url).href
)) as typeof import("../modernization/FixtureServer.js")
const builtFixture = await buildFixture("apps/website/tests/ui/StatsFixture.ts")
const assets: Record<string, Buffer | string> = {
  "/BrowserEntry.js": builtFixture.script,
  "/Jobs.css": builtFixture.css,
  "/jobs": (
    await readFile(
      resolve(fixture, "apps/playground/tests/fixtures/Fixture.html"),
      "utf8"
    )
  ).replace("/FixtureEntry.js", "/BrowserEntry.js")
}
const server = createServer((request, response) => {
  const asset = assets[request.url ?? "/"]
  if (asset === undefined) {
    response.writeHead(404)
    response.end()
    return
  }
  response.setHeader(
    "content-type",
    (request.url ?? "/").endsWith(".js")
      ? "text/javascript"
      : (request.url ?? "/").endsWith(".css")
        ? "text/css"
        : "text/html"
  )
  response.end(asset)
})
await new Promise<void>((done) => server.listen(0, "127.0.0.1", done))
let browser: import("@playwright/test").Browser | undefined
try {
  browser = await chromium.launch({
    headless: true,
    ...(process.env.UI_CHROMIUM_PATH
      ? { executablePath: process.env.UI_CHROMIUM_PATH }
      : {})
  })
  const page = await browser.newPage()
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  await page.goto(
    `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}/jobs`
  )
  await expect(page.locator(".connection-status")).toContainText("connected")
  const chart = page.getByRole("region", { name: "Job distribution" })
  const labels = [
    "Completed",
    "Active",
    "Pending",
    "Retry scheduled",
    "Dead",
    "Isolated",
    "Cancelled"
  ]
  for (const width of [1280, 390, 240]) {
    await page.setViewportSize({ width, height: 900 })
    await expect(chart.locator("svg.recharts-surface")).toBeVisible()
    await expect(chart.locator("g.recharts-pie")).toHaveAttribute("tabindex", "-1")
    assert.equal(
      await chart
        .locator('[aria-hidden="true"] [tabindex]')
        .evaluateAll(
          (nodes) =>
            nodes.filter((node) => Number(node.getAttribute("tabindex")) >= 0).length
        ),
      0
    )
    await expect(
      chart.getByRole("list", { name: "Jobs by state" }).getByRole("listitem")
    ).toHaveCount(7)
    const rows = await chart.getByRole("listitem").allTextContents()
    labels.forEach((label, index) => assert(rows[index]!.startsWith(label)))
    assert.match(await chart.innerText(), /13\s*Total jobs/)
    const box = await chart.locator("svg.recharts-surface").boundingBox()
    assert(box && box.width > 0 && box.width <= 220 && box.height > 0)
    await expect(chart.locator("path.recharts-sector").first()).toBeVisible()
    const fills = await chart
      .locator("path.recharts-sector")
      .evaluateAll((nodes) => nodes.map((node) => node.getAttribute("fill")))
    assert(fills.length > 0)
    assert(
      fills.every((fill) =>
        [
          "#c7e89f",
          "#8ebed6",
          "#8e9b83",
          "#dfbd77",
          "#da9999",
          "#b7a0d5",
          "#a9b6c2"
        ].includes(fill!)
      )
    )
  }
  // Bracket the chart with two real tab stops, then test the browser's tab order.
  await chart.evaluate((node) => {
    for (const [id, position] of [
      ["before-chart", "beforebegin"],
      ["after-chart", "afterend"]
    ] as const) {
      const button = document.createElement("button")
      button.id = id
      button.textContent = id
      node.insertAdjacentElement(position!, button)
    }
  })
  await page.locator("#before-chart").focus()
  await page.keyboard.press("Tab")
  await expect(page.locator("#after-chart")).toBeFocused()
  await page.keyboard.press("Shift+Tab")
  await expect(page.locator("#before-chart")).toBeFocused()
  await page.setViewportSize({ width: 1280, height: 900 })
  await chart.scrollIntoViewIfNeeded()
  await expect(chart.locator("svg.recharts-surface")).toHaveAttribute("width", "220")
  await page.clock.install()
  await page.addInitScript(() => {
    // Start before React mounts; a final screenshot alone cannot detect
    // Recharts' JavaScript entrance animation.
    const frames = new Set<string>()
    window.chartGeometry = frames
    const sample = () => {
      const sectors = [...document.querySelectorAll("path.recharts-sector")]
      if (sectors.length > 0) {
        frames.add(JSON.stringify(sectors.map((sector) => sector.getAttribute("d"))))
      }
      requestAnimationFrame(sample)
    }
    requestAnimationFrame(sample)
  })
  for (const reducedMotion of ["reduce", "no-preference"] as const) {
    await page.emulateMedia({ reducedMotion })
    await page.reload()
    assert.equal(
      await page.evaluate(() => matchMedia("(prefers-reduced-motion: reduce)").matches),
      reducedMotion === "reduce"
    )
    await expect(chart.locator("svg.recharts-surface")).toHaveAttribute("width", "220")
    await expect(chart.locator("g.recharts-pie")).toHaveAttribute("tabindex", "-1")
    await page.waitForFunction(() => window.chartGeometry.size > 0)
    await page.clock.runFor(2000)
    assert.equal(
      await page.evaluate(() => window.chartGeometry.size),
      1,
      `${reducedMotion}: pie geometry must be static from the first rendered sectors`
    )
    await chart.scrollIntoViewIfNeeded()
    const box = await chart.locator("svg.recharts-surface").boundingBox()
    assert(box)
    await page.mouse.move(box.x + box.width * 0.8, box.y + box.height * 0.2)
    const tooltip = chart.locator(".recharts-tooltip-wrapper")
    await expect(tooltip).toBeVisible()
    await expect(tooltip).toContainText(/jobs · \d+%/)
    await expect(tooltip).toHaveCSS("transition-duration", "0s")
  }
  assert.deepEqual(errors, [])
  console.log(
    `PASS: Chromium ${browser.version()}; chart DOM, seven-state legend/total/palette, responsive SVG, bidirectional Tab exclusion, pointer tooltip; static pie and tooltip under both motion preferences`
  )
} finally {
  try {
    await browser?.close()
  } finally {
    server.closeAllConnections()
    await new Promise<void>((done, reject) =>
      server.close((error) => (error ? reject(error) : done()))
    )
  }
}
