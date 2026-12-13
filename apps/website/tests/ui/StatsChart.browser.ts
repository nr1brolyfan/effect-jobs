import assert from "node:assert/strict"
import { createRequire } from "node:module"
import { resolve } from "node:path"
import * as Fixture from "../modernization/FixtureServer.ts"
// Finite browser regression over the real compiled UI fixture; HTTP/Playwright are test FFI.

declare global {
  interface Window {
    chartGeometry: Set<string>
  }
}
const fixture = resolve(process.env.STATS_CHART_BROWSER_FIXTURE ?? ".")
const require = createRequire(resolve(fixture, "apps/playground-worker/package.json"))
const { expect } = require("@playwright/test") as typeof import("@playwright/test")
const server = await Fixture.serveFixture(resolve(fixture, "apps/website/tests/ui/StatsFixture.ts"), "jobs")
let browser: import("@playwright/test").Browser | undefined

try {
  browser = await Fixture.launch()

  const page = await browser.newPage()
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  await page.goto(server.origin + "/jobs")
  await expect(page.locator(".connection-status")).toContainText("connected")
  const chart = page.getByRole("region", { name: "Job distribution" })
  const labels = ["Completed", "Active", "Pending", "Retry scheduled", "Dead", "Isolated", "Cancelled"]

  for (const width of [1280, 601, 600, 390, 240]) {
    await page.setViewportSize({ width, height: 900 })
    await expect(chart.locator("svg[data-distribution]")).toBeVisible()

    const legend = chart.getByRole("list", { name: "Jobs by state" })

    assert.equal(
      await chart
        .locator('[aria-hidden="true"] [tabindex]')
        .evaluateAll((nodes) => nodes.filter((node) => Number(node.getAttribute("tabindex")) >= 0).length),
      0
    )

    await expect(legend.getByRole("listitem")).toHaveCount(7)
    const rows = await chart.getByRole("listitem").allTextContents()
    labels.forEach((label, index) => assert(rows[index]!.startsWith(label)))
    assert.match(await chart.innerText(), /13\s*Total jobs/)
    const box = await chart.locator("svg[data-distribution]").boundingBox()
    assert(box && box.width > 0 && box.width <= 68 && box.height > 0)
    const arcs = chart.locator("circle[stroke]")
    await expect(arcs.first()).toBeVisible()

    const fills = await arcs.evaluateAll((nodes) => nodes.map((node) => node.getAttribute("stroke")))

    const coverage = await arcs.evaluateAll((nodes) =>
      nodes.reduce((sum, node) => sum + Number.parseFloat(node.getAttribute("stroke-dasharray")!), 0)
    )

    assert(Math.abs(coverage - 100) < 0.0001)

    assert(fills.length > 0)

    assert(
      fills.every((fill) =>
        ["#65dfad", "#79baff", "#b4bfce", "#ffcb75", "#ff898c", "#c5a1ff", "#9da8ba"].includes(fill!)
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
  await page.clock.install()

  await page.addInitScript(() => {
    // Sample geometry from the first render, not just the final screenshot.
    const frames = new Set<string>()
    window.chartGeometry = frames

    const sample = () => {
      const sectors = [...document.querySelectorAll("svg[data-distribution] circle[stroke]")]

      if (sectors.length > 0) {
        frames.add(JSON.stringify(sectors.map((sector) => sector.getAttribute("stroke-dasharray"))))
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

    await expect(chart.locator("svg[data-distribution]")).toHaveAttribute("aria-hidden", "true")
    await page.waitForFunction(() => window.chartGeometry.size > 0)
    await page.clock.runFor(2000)

    assert.equal(
      await page.evaluate(() => window.chartGeometry.size),
      1,
      `${reducedMotion}: pie geometry must be static from the first rendered sectors`
    )

    await chart.scrollIntoViewIfNeeded()
    const arcs = chart.locator("circle[stroke]")

    for (const arc of await arcs.all()) {
      await expect(arc.locator("title")).toContainText(/jobs · \d+%/)
      await expect(arc).toHaveCSS("transition-duration", "0s")
    }
  }

  assert.deepEqual(errors, [])

  console.log(
    `PASS: Chromium ${browser.version()}; chart DOM, seven-state legend/total/palette, responsive SVG, bidirectional Tab exclusion, pointer tooltip; static pie and tooltip under both motion preferences`
  )
} finally {
  try {
    await browser?.close()
  } finally {
    await server.close()
  }
}
