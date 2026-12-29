import assert from "node:assert/strict"
import { mkdirSync, writeFileSync, readFileSync, readdirSync } from "node:fs"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { expect } from "@playwright/test"
import { extractRegion } from "../../src/components/docs/ExtractExample.ts"
import { launch } from "../modernization/FixtureServer.ts"
import { serveGuide } from "../modernization/Guide.ts"

// Built static docs only. No backend, private data, or hosted qualification.
const repository = fileURLToPath(new URL("../../../../", import.meta.url))

const evidence = resolve(
  repository,
  process.env["SITE_EVIDENCE_DIRECTORY"] ?? "apps/website/dist/evidence/evidence"
)

mkdirSync(evidence, { recursive: true })

const server = await serveGuide()
let browser: import("@playwright/test").Browser | undefined
const failures: string[] = []

try {
  const origin = server.origin
  browser = await launch()
  // Parse the built artifact in Chromium: invalid paragraphs are repaired before
  // selectors run, so child structure (not `p p`) is the regression oracle.
  const artifactAudit = []
  const parser = await browser.newPage()
  const built = resolve(repository, "apps/website/dist/site")

  for (const file of readdirSync(built, { recursive: true, encoding: "utf8" }).filter((file) =>
    file.endsWith(".html")
  )) {
    const html = readFileSync(resolve(built, file), "utf8")

    const audit = await parser.evaluate((html) => {
      const doc = new DOMParser().parseFromString(html, "text/html")

      return {
        selected: doc.querySelector(".sl-markdown-content")
          ? [...doc.querySelectorAll('.ej-nav-group a[aria-current="page"]')].map((link) =>
              link.getAttribute("href")
            )
          : null,
        sourceParagraphs: (html.match(/<p(?:\s|>)/g) ?? []).length,
        parsedParagraphs: doc.querySelectorAll("p").length,
        emptyParagraphs: [...doc.querySelectorAll(".sl-markdown-content p")].filter(
          (p) => !p.textContent.trim()
        ).length,
        blockInParagraph: doc.querySelectorAll("p :is(p,div,ul,ol,pre,section)").length
      }
    }, html)

    if (file.startsWith("docs/") && audit.selected) {
      assert.deepEqual(
        audit.selected,
        ["/" + file.replace(/\/index\.html$/, "")],
        `${file}: sidebar selection`
      )
    }

    if (process.env["SITE_TYPOGRAPHY_BASELINE"] !== "1") {
      assert.equal(
        audit.parsedParagraphs,
        audit.sourceParagraphs,
        `${file}: parser must not create repaired paragraphs`
      )

      assert.equal(audit.emptyParagraphs, 0, `${file}: no stray empty paragraphs`)
      assert.equal(audit.blockInParagraph, 0, `${file}: valid prose content`)
    }

    artifactAudit.push({ file, ...audit })
  }

  await parser.close()
  writeFileSync(`${evidence}/artifact-audit.json`, JSON.stringify(artifactAudit, null, 2) + "\n")
  const typography: Array<ReturnType<typeof inspectTypography> & { route: string; codeStyle?: unknown }> = []
  const baseline = process.env["SITE_TYPOGRAPHY_BASELINE"] === "1"

  const inspectTypography = () => {
    const box = (element: Element | null | undefined) => {
      if (!element) {
        return null
      }

      const { x, y, width, height, right, bottom } = element.getBoundingClientRect()

      return { x, y, width, height, right, bottom }
    }

    const article = document.querySelector(".sl-markdown-content")

    if (!article) {
      throw new Error("Missing documentation article")
    }

    const paragraphs = [...article.querySelectorAll(":scope > p")].map((p) => {
      const style = getComputedStyle(p)
      const range = document.createRange()
      range.selectNodeContents(p)

      return {
        text: p.textContent,
        box: box(p),
        whiteSpace: style.whiteSpace,
        maxWidth: style.maxWidth,
        textWrap: style.textWrap,
        lines: new Set([...range.getClientRects()].map((r) => Math.round(r.y))).size,
        breaks: p.querySelectorAll("br").length
      }
    })

    return {
      viewport: innerWidth,
      article: box(article),
      heading: box(document.querySelector("h1")),
      headings: [...article.querySelectorAll(":scope > .sl-heading-wrapper")].map(box),
      code: box(article.querySelector(".expressive-code")),
      toc: box(document.querySelector(".right-sidebar-container")),
      overflow: document.documentElement.scrollWidth > innerWidth,
      paragraphs,
      rows: [...article.querySelectorAll(".ej-outcome-list > div")].map((row) => ({
        box: box(row),
        tags: [...row.children].map((c) => c.tagName),
        texts: [...row.children].map((c) => c.textContent.trim()),
        label: box(row.firstElementChild),
        description: box(row.children[1]),
        paragraphs: row.querySelectorAll("p").length,
        empty: [...row.querySelectorAll("p")].filter((p) => !p.textContent.trim()).length,
        nestedBlocks: row.querySelectorAll("p :is(p,div,ul,ol,pre,section)").length
      }))
    }
  }

  const assertTypography = (value: ReturnType<typeof inspectTypography>) => {
    assert(value.heading && value.article)
    assert.equal(value.overflow, false, "page overflow")
    assert.ok(Math.abs(value.heading.x - value.article.x) < 1, "shared title start")

    for (const heading of value.headings) {
      assert(heading)
      assert.ok(Math.abs(heading.x - value.article.x) < 1, "shared heading start")
    }

    if (value.code) {
      assert.ok(Math.abs(value.code.x - value.article.x) < 1, "shared code start")
    }

    for (const p of value.paragraphs) {
      assert.equal(p.whiteSpace, "normal", "normal prose whitespace")
      assert.equal(p.textWrap, "wrap", "natural prose wrap")
      assert.equal(p.maxWidth, "none", "no secondary prose measure")
      assert.equal(p.breaks, 0, "no manual prose line breaks")
      assert(p.box)
      assert.ok(Math.abs(p.box.width - value.article.width) < 1, "prose fills article")
    }

    if (value.rows.length) {
      assert.equal(value.rows.length, 3)
    }

    for (const row of value.rows) {
      assert.deepEqual(row.tags, ["STRONG", "DIV"], "exact label and prose cell; no parser repairs")
      assert.ok(row.texts.every(Boolean), "no empty grid cells")
      assert.equal(row.paragraphs, 1, "one description paragraph")
      assert.equal(row.empty, 0)
      assert.equal(row.nestedBlocks, 0)
      const stacked = value.viewport < 800 || value.article.width <= 608

      assert(row.description && row.label && row.box, "missing outcome cell geometry")

      if (stacked) {
        assert.ok(row.description.y >= row.label.bottom - 1, "stacked description")
        assert.ok(Math.abs(row.description.width - row.box.width) < 1, "full stacked width")
      } else {
        assert.ok(row.description.x >= row.label.right + 18, "description in second track")
        assert.ok(row.description.width > 300, "Unknown must not occupy label track")
        assert.ok(Math.abs(row.description.right - row.box.right) < 1)
      }
    }

    if (value.viewport >= 1152) {
      assert(value.toc, "missing desktop TOC")
      assert.ok(value.toc.x >= value.article.right + 30, "TOC has its own track")
    }
  }

  for (const route of [
    "concepts/api-design-decisions",
    "persistence/transactions",
    "",
    "start/why-background-jobs"
  ]) {
    const page = await browser.newPage({
      viewport: { width: 1920, height: 1000 },
      reducedMotion: "reduce"
    })

    page.on("pageerror", (error) => failures.push(error.message))
    const response = await page.goto(origin + (route ? "/docs/" + route : "/docs"))
    assert(response)

    assert.equal(
      await response.text(),
      readFileSync(resolve(repository, "apps/website/dist/site/docs", route, "index.html"), "utf8"),
      "HTTP serves exact built artifact"
    )

    await page.evaluate(() => document.fonts.ready)

    for (const width of [1920, 1440, 1024, 390, 1100, 1040, 980, 440, 360]) {
      await page.setViewportSize({ width, height: width < 500 ? 844 : 1000 })

      const value: ReturnType<typeof inspectTypography> & {
        route: string
        codeStyle?: unknown
      } = { ...(await page.evaluate(inspectTypography)), route }

      typography.push(value)

      if (!baseline) {
        assertTypography(value)
      }

      if (route === "concepts/api-design-decisions") {
        const snippets = (
          [
            ["Contracts.ts", "contract"],
            ["First.ts", "request"]
          ] as const
        ).map(([file, region]) =>
          extractRegion(
            readFileSync(resolve(repository, "apps/website/examples/docs/orders", file), "utf8"),
            region
          )
        )

        const panels = page.locator(".expressive-code")
        await expect(panels).toHaveCount(snippets.length)
        await expect(page.locator("job-visual")).toHaveCount(0)

        for (let index = 0; index < snippets.length; index++) {
          const lines = await panels.nth(index).locator(".ec-line .code").allTextContents()

          assert.equal(
            lines.map((line) => line.replaceAll("\u200b", "").replaceAll("\n", "")).join("\n"),
            snippets[index],
            "API design snippet matches typechecked source"
          )

          assert.ok(
            lines.every((line) => !/\byield\s+\*|\byield\*[\t ]*$/.test(line)),
            "Rendered yield* stays joined to its expression"
          )
        }

        if ([1440, 390].includes(width)) {
          await panels.nth(1).screenshot({
            path: `${evidence}/api-design-yield-${width}.png`
          })
        }
      } else if (route !== "start/why-background-jobs") {
        const sourceByRoute: Record<string, readonly [string, string]> = {
          "persistence/transactions": ["PlaceOrder.ts", "request"],
          "": ["Inline.ts", "request"]
        }

        const source = sourceByRoute[route]
        assert(source, `Missing example for ${route}`)
        const [sourcePath, region] = source

        const panel = page
          .locator(".expressive-code")
          .filter({
            has: page.locator(".title").getByText(sourcePath, { exact: true })
          })
          .first()

        const expected = extractRegion(
          readFileSync(resolve(repository, "apps/website/examples/docs/orders", sourcePath), "utf8"),
          region
        )

        await expect(panel.locator(".title")).toHaveText(sourcePath)
        await expect(page.locator(".ej-code-role").first()).toBeVisible()
        const rendered = await panel.locator(".ec-line .code").allTextContents()

        assert.equal(
          rendered.map((line) => line.replaceAll("\u200b", "").replaceAll("\n", "")).join("\n"),
          expected,
          "snippet indentation and logical blank lines"
        )

        await page.context().grantPermissions(["clipboard-read", "clipboard-write"])
        await panel.getByRole("button", { name: "Copy to clipboard" }).click()

        assert.equal(
          await page.evaluate(() => navigator.clipboard.readText()),
          expected,
          "actual source copy"
        )

        value.codeStyle = await panel
          .locator(".code")
          .first()
          .evaluate((code) => {
            const style = getComputedStyle(code)

            return {
              whiteSpace: style.whiteSpace,
              fontSize: style.fontSize,
              lineHeight: style.lineHeight,
              padding: style.padding
            }
          })
      }

      const labels = await page.locator(".expressive-code .header .title").evaluateAll((elements) =>
        elements
          .filter((e) => e.getBoundingClientRect().width > 0)
          .map((e) => ({
            text: e.textContent,
            scrollHeight: e.scrollHeight,
            clientHeight: e.clientHeight,
            scrollWidth: e.scrollWidth,
            clientWidth: e.clientWidth
          }))
      )

      for (const label of labels) {
        assert.ok(label.scrollHeight <= label.clientHeight + 1, `fully readable file label: ${label.text}`)
        assert.ok(label.scrollWidth <= label.clientWidth + 1, `wrapped file label: ${label.text}`)
      }

      await page.evaluate(() => {
        scrollTo(0, 0)

        return new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))
      })

      if ([1920, 1440, 1024, 390].includes(width)) {
        await page.screenshot({
          path: `${evidence}/${route.replaceAll("/", "-")}-${width}-prose.png`
        })

        if (await page.locator(".expressive-code").count()) {
          await page
            .locator(".expressive-code")
            .first()
            .evaluate((panel) => {
              panel.scrollIntoView({ block: "start" })
              scrollBy(0, -145)
            })

          await page.screenshot({
            path: `${evidence}/${route.replaceAll("/", "-")}-${width}-code.png`
          })
        }

        const middle = page.locator(".sl-markdown-content > .sl-heading-wrapper").nth(1)

        if (await middle.count()) {
          await middle.evaluate((heading) => {
            heading.scrollIntoView({ block: "start" })
            scrollBy(0, -145)
          })

          await page.screenshot({
            path: `${evidence}/${route.replaceAll("/", "-")}-${width}-middle.png`
          })
        }

        if (route === "") {
          await page
            .locator('[data-job-visual="handoff"]')
            .screenshot({ path: `${evidence}/order-flow-${width}.png` })
        }

        if (value.rows.length) {
          await page
            .locator(".ej-outcome-list > div")
            .last()
            .evaluate((row) => row.scrollIntoView({ block: "center" }))

          await page.evaluate(
            () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))
          )

          await page.screenshot({ path: `${evidence}/unknown-${width}.png` })
          await page.evaluate(() => scrollTo(0, 0))
        }
      }
    }

    if (!baseline) {
      const variations = typography.filter((v) => v.route === route && [1100, 1040, 980].includes(v.viewport))

      const widths = variations.map((v) => {
        const box = v.paragraphs[0]?.box
        assert(box, `Missing first paragraph on ${route} at ${v.viewport}px`)

        return Math.round(box.width)
      })

      assert.equal(new Set(widths).size, 3, "prose width follows available track")

      assert.ok(
        new Set(variations.map((v) => v.paragraphs.map((p) => p.lines).join(","))).size > 1,
        "natural line reflow at nearby widths"
      )
    }

    if (route === "persistence/transactions" && !baseline) {
      await page.setViewportSize({ width: 1920, height: 1000 })
      const original = await page.locator(".ej-outcome-list").innerHTML()

      await page
        .locator(".ej-outcome-list > div")
        .last()
        .evaluate((row) => {
          row.innerHTML =
            "<strong>Commit outcome Unknown</strong><p><p>A lost response does not prove rollback.</p></p>"
        })

      const repaired = await page.evaluate(inspectTypography)

      assert.throws(
        () => assertTypography(repaired),
        /exact label and prose cell/,
        "old nested markup negative control"
      )

      await page.locator(".ej-outcome-list").evaluate((list, html) => {
        list.innerHTML = html
      }, original)

      const narrow = await page.addStyleTag({
        content: ".sl-markdown-content > p { width: min(100%, 38rem) !important; }"
      })

      const badWidth = await page.evaluate(inspectTypography)

      assert.throws(
        () => assertTypography(badWidth),
        /prose fills article/,
        "old narrow prose negative control"
      )

      await narrow.evaluate((element) => element.parentNode?.removeChild(element))
    }

    await page.close()
  }

  for (const route of [
    "concepts/api-design-decisions",
    "persistence/transactions",
    "",
    "operations/production-checklist",
    "start/why-background-jobs"
  ]) {
    const noJs = await browser.newPage({
      javaScriptEnabled: false,
      viewport: { width: 390, height: 844 }
    })

    await noJs.goto(origin + (route ? "/docs/" + route : "/docs"))
    await expect(noJs.getByRole("heading", { level: 1 })).toBeVisible()

    if (!baseline) {
      assertTypography(await noJs.evaluate(inspectTypography))
    }

    await noJs.close()
  }

  writeFileSync(
    `${evidence}/typography.json`,
    JSON.stringify(
      {
        baseline,
        typography,
        negativeControls: baseline
          ? "not run"
          : "parser-repaired nested paragraph and 38rem prose both rejected"
      },
      null,
      2
    ) + "\n"
  )

  for (const viewport of [
    { width: 1440, height: 1000 },
    { width: 390, height: 844 }
  ]) {
    const page = await browser.newPage({ viewport, reducedMotion: "reduce" })
    page.on("pageerror", (error) => failures.push(error.message))

    page.on("console", (message) => {
      if (message.type() === "error") {
        failures.push(message.text())
      }
    })

    await page.goto(origin + "/docs")
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Getting Started")
    assert.equal(await page.evaluate(() => document.documentElement.dataset["theme"]), "dark")
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
    await page.keyboard.press("Tab")
    await expect(page.getByRole("link", { name: "Skip to content" })).toBeFocused()
    await page.getByRole("button", { name: "Search", exact: true }).click()
    await page.locator("#starlight__search input").fill("durable")
    await expect(page.locator(".pagefind-ui__result-link").first()).toBeVisible()
    await page.keyboard.press("Escape")
    await expect(page.getByRole("dialog")).not.toBeVisible()
    await expect(page.getByRole("button", { name: "Search", exact: true })).toBeFocused()

    const contrast = await page.evaluate(() => {
      const luminance = (color: string) => {
        const [red, green, blue] = (color.match(/[0-9.]+/g) ?? [])
          .slice(0, 3)
          .map(Number)
          .map((value) => {
            const channel = value / 255

            return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4
          })

        if (red === undefined || green === undefined || blue === undefined) {
          throw new Error(`Missing RGB channels in ${color}`)
        }

        return red * 0.2126 + green * 0.7152 + blue * 0.0722
      }

      const style = getComputedStyle(document.body)
      const foreground = luminance(style.color)
      const background = luminance(style.backgroundColor)

      return (Math.max(foreground, background) + 0.05) / (Math.min(foreground, background) + 0.05)
    })

    assert.ok(contrast >= 4.5, "body text contrast")

    await page.evaluate(() => {
      document.documentElement.style.zoom = "2"
    })

    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      true,
      "200% zoom overflow"
    )

    await page.evaluate(() => {
      document.documentElement.style.zoom = ""
    })

    await page.screenshot({
      path: `${evidence}/docs-${viewport.width}.png`,
      fullPage: true
    })

    await page
      .locator(".sl-markdown-content")
      .getByRole("link", { name: "production checklist", exact: true })
      .click()

    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Production checklist")
    await expect(page.locator('.ej-nav-group a[aria-current="page"]')).toHaveText("Production checklist")
    await expect(page.locator(".sl-markdown-content input[type=checkbox]")).toHaveCount(21)
    await expect(page.locator(".sl-markdown-content pre")).toHaveCount(5)

    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      true,
      "production checklist has no document overflow"
    )

    await page.screenshot({
      path: `${evidence}/production-checklist-${viewport.width}.png`,
      fullPage: true
    })

    await page.close()
  }

  for (const width of [1440, 390]) {
    const navigation = await browser.newPage({ viewport: { width, height: 850 } })
    navigation.on("pageerror", (error) => failures.push(error.message))
    await navigation.goto(`${origin}/docs/reference`)
    await expect(navigation).toHaveURL(`${origin}/docs/reference/modules`)
    const reference = navigation.getByRole("region", { name: "API Reference" })

    const openMobileMenu = async () => {
      if (width < 768) {
        await navigation.locator(".sl-menu-button").click()
      }
    }

    await openMobileMenu()

    await expect(reference.getByRole("link", { name: "Public modules" })).toHaveAttribute(
      "aria-current",
      "page"
    )

    await expect(reference.getByRole("link", { name: "Overview", exact: true })).toHaveCount(0)

    await navigation.goto(`${origin}/docs/reference/modules/postgres`)
    await openMobileMenu()
    const active = reference.locator('a[aria-current="page"]')
    await expect(active).toHaveText("postgres")
    await expect(active).toBeVisible()
    await expect(reference.getByRole("link", { name: "sqlite", exact: true })).toBeVisible()
    await expect(reference.getByRole("link", { name: "Jobs", exact: true })).toHaveCount(0)

    if (width >= 800) {
      const sidebar = navigation.locator("#starlight__sidebar")

      await sidebar.evaluate((pane) => {
        pane.scrollTop = 350
      })

      assert.equal(await sidebar.evaluate((pane) => pane.scrollTop), 350)
      await navigation.goto(`${origin}/docs/reference/modules/sqlite`)
      await expect.poll(() => sidebar.evaluate((pane) => pane.scrollTop)).toBe(350)
      await navigation.evaluate(() => window.scrollTo(0, 300))
      await navigation.goto(`${origin}/docs/reference`)
      await expect(navigation).toHaveURL(`${origin}/docs/reference/modules`)
      await expect.poll(() => sidebar.evaluate((pane) => pane.scrollTop)).toBe(350)
      assert.equal(await navigation.evaluate(() => window.scrollY), 0)
    }

    await navigation.close()

    const page = await browser.newPage({
      viewport: { width, height: 850 },
      reducedMotion: "reduce"
    })

    page.on("pageerror", (error) => failures.push(error.message))

    const openLab = async (slug: string, section = "deep-dives") => {
      const response = await page.goto(`${origin}/docs/${section}/${slug}`)
      assert.equal(response?.status(), 200)
      const lab = page.locator("figure.wd")
      await lab.scrollIntoViewIfNeeded()
      await expect(lab.locator("xpath=ancestor::astro-island")).not.toHaveAttribute("ssr", "")
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width)

      return lab
    }

    const worker = await openLab("worker-limits")
    await worker.getByRole("slider", { name: "Workers", exact: true }).press("End")
    await expect(worker.getByRole("region", { name: "Worker 3" })).toBeVisible()

    await expect(worker.getByRole("group", { name: "Simulated drain statistics" })).toContainText(
      "peak running"
    )

    const budgets = await openLab("budgets")
    const elapsed = budgets.getByRole("slider", { name: "Scheduling delay" })

    for (let i = 0; i < 3; i++) {
      await elapsed.press("ArrowRight")
    }

    await expect(budgets.getByRole("status")).toContainText("Missing 100 ms")

    const retry = await openLab("durable-retries")

    for (let i = 0; i < 4; i++) {
      await retry.getByRole("button", { name: "Step" }).click()
    }

    await expect(retry.getByRole("region", { name: "PostgreSQL" })).toContainText("Retrying")
    await expect(retry.getByRole("region", { name: "Worker" })).toContainText("Too early to claim")

    const outcomes = await openLab("job-states")
    await outcomes.getByRole("button", { name: "Lost response" }).click()

    for (let i = 0; i < 3; i++) {
      await outcomes.getByRole("button", { name: "Step" }).click()
    }

    await expect(outcomes.getByRole("region", { name: "PostgreSQL" })).toContainText("Running")
    await expect(outcomes.getByRole("region", { name: "Worker" })).toContainText("Response lost")

    const rollout = await openLab("migrations")
    await rollout.getByRole("button", { name: "Producer first" }).click()

    for (let i = 0; i < 2; i++) {
      await rollout.getByRole("button", { name: "Step" }).click()
    }

    await expect(rollout.getByRole("region", { name: "Worker fleet" })).toContainText("v1 only")
    await expect(rollout.locator("figcaption")).toContainText("v2 remains pending")

    const encryption = await openLab("encryption")
    await encryption.getByRole("button", { name: "Remove K1 too soon" }).click()

    for (let i = 0; i < 3; i++) {
      await encryption.getByRole("button", { name: "Step" }).click()
    }

    await expect(encryption.getByRole("region", { name: "Worker" })).toContainText("Open failed")

    const flow = await openLab("flows", "execution")
    const next = flow.getByRole("button", { name: "Step" })

    await next.click()
    await expect(flow.getByRole("region", { name: "Parent" })).toContainText("WaitingForChildren")
    await next.click()
    await next.click()
    await expect(flow.getByRole("region", { name: "Parent" })).toContainText("[5, 7]")
    await expect(flow.getByRole("region", { name: "Caller" })).not.toContainText("12")
    await next.click()
    await next.click()
    await expect(flow.getByRole("region", { name: "Caller" })).toContainText("12")
    await flow.screenshot({ path: `${evidence}/stock-flow-${width}.png` })
    await flow.getByRole("button", { name: "East fails" }).click()

    for (let i = 0; i < 3; i++) {
      await next.click()
    }

    await expect(flow.getByRole("region", { name: "Parent" })).toContainText("Children")
    await expect(flow.getByRole("region", { name: "Caller" })).not.toContainText("12")

    const repeat = await openLab("repeatable-jobs", "execution")
    await repeat.getByRole("button", { name: "Step" }).click()
    await repeat.getByRole("button", { name: "Step" }).click()
    await expect(repeat.getByRole("region", { name: "Latest job" })).toContainText("09:45")
    await expect(repeat.getByRole("region", { name: "stock.west" })).toContainText("10:00")
    await repeat.getByRole("button", { name: "Two schedulers" }).click()

    for (let i = 0; i < 3; i++) {
      await repeat.getByRole("button", { name: "Step" }).click()
    }

    await expect(repeat.getByRole("region", { name: "Scheduler" })).toContainText("Skipped")
    const recovery = await openLab("recovery", "execution")

    for (let i = 0; i < 5; i++) {
      await recovery.getByRole("button", { name: "Step" }).click()
    }

    await expect(recovery.getByRole("region", { name: "Job J07" })).toContainText("Succeeded")
    await expect(recovery.getByRole("region", { name: "Mail provider" }).locator("dd").last()).toHaveText("1")

    await page.goto(`${origin}/docs/operations/dashboard`)
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Build a jobs admin dashboard")
    await expect(page.getByRole("table")).toHaveCount(2)

    assert(
      await page
        .getByRole("table")
        .evaluateAll((tables) => tables.every((t) => t.scrollWidth <= t.clientWidth))
    )

    await page.locator(".sl-markdown-content").getByRole("link", { name: "local playground" }).click()
    await expect(page).toHaveURL(`${origin}/docs/playground#walk-through-a-repair`)
    await page.close()
  }

  const page = await browser.newPage({ javaScriptEnabled: false })
  await page.goto(origin + "/docs")
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible()
  await expect(page.getByRole("heading", { name: "Your first job" })).toBeVisible()
  await page.close()
  assert.deepEqual(failures, [])

  writeFileSync(
    `${evidence}/browser.json`,
    JSON.stringify(
      {
        desktop: "PASS",
        mobile: "PASS",
        keyboard: "PASS",
        reducedMotion: "PASS",
        noJs: "PASS",
        search: "PASS",
        zoom: "PASS (200%)",
        contrast: "PASS (body text >=4.5:1)",
        errors: failures
      },
      null,
      2
    ) + "\n"
  )

  console.log("PASS: built docs desktop/mobile, keyboard, reduced motion, no-JS and Pagefind search")
} catch (error) {
  writeFileSync(`${evidence}/browser-failure.json`, JSON.stringify({ errors: failures }, null, 2))
  throw error
} finally {
  try {
    await browser?.close()
  } finally {
    await server.close()
  }
}
