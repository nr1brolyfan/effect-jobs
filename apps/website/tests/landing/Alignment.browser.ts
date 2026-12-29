// Portable default: normal dependencies + dist/site (or allowed native builddir).
// No task baseline or historical image is required. Optional owner evidence mode:
// DOCS_ALIGNMENT_PRESERVATION_MANIFEST=/path/approved.json (see Preservation.ts).
// DOCS_ALIGNMENT_EVIDENCE_DIRECTORY redirects reports only, never served inputs.
import assert from "node:assert/strict"
import { readFile, mkdir, writeFile } from "node:fs/promises"
import { basename, resolve } from "node:path"
import { expect, type Locator } from "@playwright/test"
import * as Browser from "./Browser.ts"
import * as Preservation from "./Preservation.ts"
import * as SharedStyles from "./SharedStyles.ts"

const output = resolve(process.env["DOCS_ALIGNMENT_BUILD_DIRECTORY"] ?? Browser.site)
assert([Browser.site, resolve("apps/website/dist/hosting/client")].includes(output))
const before = process.argv.includes("--before")

const docsEvidence = resolve(
  process.env["DOCS_EVIDENCE_DIRECTORY"] ??
    (output === Browser.site
      ? ".toolchain/walkthrough-final/f1-correction"
      : ".toolchain/docs-landing-alignment/native-styles"),
  before ? "before" : "after"
)

const evidence = resolve(
  process.env["DOCS_ALIGNMENT_EVIDENCE_DIRECTORY"] ?? ".toolchain/docs-landing-alignment",
  output.endsWith("/client") ? "native-browser" : "browser"
)

await mkdir(evidence, { recursive: true })
await mkdir(docsEvidence, { recursive: true })

assert(
  !before || process.env["DOCS_ALIGNMENT_PRESERVATION_MANIFEST"] === undefined,
  "Historical stylesheet reproduction is separate from preservation"
)

const preservation =
  process.env["DOCS_ALIGNMENT_PRESERVATION_MANIFEST"] === undefined
    ? null
    : await Preservation.readOwnerPreservation(process.env["DOCS_ALIGNMENT_PRESERVATION_MANIFEST"])

const ownerScreenshots: Array<Awaited<ReturnType<typeof Preservation.compareOwnerLanding>>> = []
const indexSha256 = SharedStyles.sha(await readFile(resolve(output, "index.html")))
const server = await Browser.start(output)
const { browser, port, origin } = server

const results = {
  output,
  scope: "portable docs and current-page landing style comparison",
  ownerPreservation: preservation
    ? {
        status: "PENDING",
        manifest: preservation.manifest,
        sourceChecks: preservation.sourceChecks,
        screenshots: ownerScreenshots
      }
    : {
        status: "NOT_REQUESTED",
        detail:
          "No approved-before source/image comparison was run; current landing is captured for computed-style comparison only."
      },
  port,
  chromium: browser.version(),
  landing: new Array<Record<string, unknown>>(),
  routes: new Array<Record<string, unknown>>(),
  styleComparison: new Array<Record<string, unknown>>(),
  screenshots: new Array<string>(),
  errors: new Array<string>(),
  violations: new Array<Browser.Violation>(),
  ...Browser.initialStatus()
}

const checks: Array<
  Awaited<ReturnType<typeof SharedStyles.inspect>> & {
    width: number
    path: string
    routes: string[]
    searchUnderEmittedCsp: boolean
  }
> = []

const typography = (node: Element) => {
  const style = getComputedStyle(node)

  return {
    font: style.fontFamily,
    size: style.fontSize,
    lineHeight: style.lineHeight,
    color: style.color,
    background: style.backgroundColor,
    radius: style.borderBottomRightRadius,
    border: style.borderBottomColor
  }
}

try {
  for (const width of [1440, 390, 320] as const) {
    if (before && width === 320) {
      continue
    }

    const context = await browser.newContext({
      viewport: { width, height: 1000 },
      colorScheme: "light",
      reducedMotion: "reduce"
    })

    await Browser.observePolicy(context)

    const page = await context.newPage()
    page.on("pageerror", (error) => results.errors.push(error.message))

    page.on("console", (message) => {
      if (message.type() === "error") {
        results.errors.push(message.text())
      }
    })

    const shot = async (label: string, locator?: Locator | null, fullPage = true) => {
      const name = `${width}-${label}.png`

      if (locator) {
        await locator.screenshot({ path: resolve(evidence, name) })
      } else {
        await page.screenshot({ path: resolve(evidence, name), fullPage })
      }

      results.screenshots.push(name)
    }

    const overflow = async () =>
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))

    const openMenu = async () => {
      if (width < 800) {
        const toggle = page.getByRole("button", { name: /menu/i })

        if ((await toggle.getAttribute("aria-expanded")) !== "true") {
          await toggle.click()
        }
      }
    }

    if (before) {
      await page.goto(origin + "/docs")
      const check = await SharedStyles.inspect(page, output, resolve(docsEvidence, `${width}-docs.png`), true)
      checks.push({ ...check, width, path: "/docs", routes: [], searchUnderEmittedCsp: false })
      await page.screenshot({ path: resolve(docsEvidence, `${width}-docs.png`), fullPage: true })
      results.violations.push(...(await page.evaluate(() => window.landingViolations)))
      await context.close()
      continue
    }

    await page.goto(origin)
    await expect(page.locator(".stage-button")).toHaveCount(9)
    await page.evaluate(() => document.fonts.ready)

    const landing = {
      width,
      body: await page.locator("body").evaluate(typography),
      heading: await page.locator("#transaction-title").evaluate(typography),
      code: await page.locator(".code-panel pre").first().evaluate(typography),
      panel: await page.locator(".code-panel").first().evaluate(typography),
      header: await page.locator(".file-label").first().evaluate(typography),
      accent: await page.evaluate(() =>
        getComputedStyle(document.documentElement).getPropertyValue("--accent").trim()
      ),
      tokens: await page.locator(".code-panel pre span[style]").evaluateAll((nodes) =>
        nodes
          .map((node) => ({
            text: node.textContent.trim(),
            color: getComputedStyle(node).color
          }))
          .filter((token) => token.text)
      )
    }

    await shot("landing-full")
    await shot("landing-hero", null, false)
    const fullSha256 = SharedStyles.sha(await readFile(resolve(evidence, `${width}-landing-full.png`)))

    if (preservation && width !== 320) {
      ownerScreenshots.push(
        await Preservation.compareOwnerLanding(preservation, width, {
          full: resolve(evidence, `${width}-landing-full.png`),
          hero: resolve(evidence, `${width}-landing-hero.png`)
        })
      )
    }

    results.landing.push({ ...landing, fullSha256 })
    await page.goto(origin + "/docs")
    await expect(page.locator("h1")).toBeVisible()
    await shot("docs-full")
    await page.keyboard.press("Tab")
    await expect(page.getByRole("link", { name: "Skip to content" })).toBeFocused()
    await page.keyboard.press("Enter")
    await openMenu()
    await page.locator('.ej-nav-group a[href="/docs/reference/modules"]').click()
    await page.locator('.sl-markdown-content a[href="/docs/reference/modules/job"]').click()
    await openMenu()
    const defining = page.locator('.ej-nav-group a[href="/docs/reference/definitions"]')
    await expect(defining).toHaveText("Definitions and production")
    await expect(defining).toHaveAttribute("href", "/docs/reference/definitions")
    await defining.click()
    await expect(page).toHaveURL(origin + "/docs/reference/definitions")
    await expect(page.locator("h1")).toHaveText("Definitions and production")
    await expect(page.locator('.ej-nav-group a[aria-current="page"]')).toHaveCount(1)

    await expect(page.locator('.ej-nav-group a[aria-current="page"]')).toHaveText(
      "Definitions and production"
    )

    assert.equal(await page.evaluate(() => location.hash), "")
    await shot("definitions-full")

    if (width < 800) {
      const tables = page.locator(".sl-markdown-content table")

      const index = await tables.evaluateAll((nodes) =>
        nodes.findIndex((node) => node.scrollWidth > node.clientWidth)
      )

      assert(index >= 0, "Reference tables must scroll locally on mobile")
      const table = tables.nth(index)
      await table.focus()
      await expect(table).toBeFocused()
      await page.keyboard.press("ArrowRight")
      await expect.poll(() => table.evaluate((node) => node.scrollLeft)).toBeGreaterThan(0)

      await table.evaluate((node) => {
        node.scrollLeft = node.scrollWidth
      })

      await shot("reference-local-scroll", table)
    }

    await openMenu()
    await page.locator('.ej-nav-group a[href="/docs"]').click()
    await expect(page).toHaveURL(origin + "/docs")
    await expect(page.locator("h1")).toHaveText("Getting Started")
    await expect(page.locator('.ej-nav-group a[aria-current="page"]')).toHaveText("Getting Started")
    const tutorialBody = await page.locator("body").evaluate(typography)
    const heading = await page.locator(".sl-markdown-content h2").first().evaluate(typography)
    const example = page.locator(".expressive-code").filter({ hasText: "placeOrder" }).first()
    const code = await example.locator("pre > code").evaluate(typography)
    const panel = await example.locator("pre").evaluate(typography)
    const header = await example.locator(".frame .header").evaluate(typography)

    const headerPaint = await example.locator(".frame .header").evaluate((node) => {
      const title = node.querySelector(".title")
      const frame = node.closest(".frame")

      if (!title || !frame) {
        throw new Error("Missing example title or frame")
      }

      return {
        before: getComputedStyle(node, "::before").backgroundColor,
        title: getComputedStyle(title).backgroundColor,
        frame: getComputedStyle(frame).backgroundColor,
        gradient: getComputedStyle(node).backgroundImage,
        height: node.getBoundingClientRect().height
      }
    })

    await shot("code-panel", example)

    const tokens = await page.locator(".expressive-code .ec-line span[style]").evaluateAll((nodes) =>
      nodes
        .map((node) => ({
          text: node.textContent.trim(),
          color: getComputedStyle(node).color
        }))
        .filter((token) => token.text)
    )

    const common = ["const", "yield", "function", '"orders"'].flatMap((text) => {
      const left = landing.tokens.find((token) => token.text === text)
      const right = tokens.find((token) => token.text === text)

      return left && right ? [{ text, landing: left.color, docs: right.color }] : []
    })

    assert(common.length >= 2)

    for (const token of common) {
      assert.equal(token.docs, token.landing, token.text)
    }

    assert(new Set(tokens.map((token) => token.color)).size >= 4)
    const normalPalette = [...new Set(landing.tokens.map((token) => token.color))]

    for (const color of normalPalette) {
      assert(
        tokens.some((token) => token.color === color),
        `Native Github Dark token: ${color}`
      )
    }

    assert.equal(tutorialBody.background, landing.body.background)
    assert.equal(tutorialBody.font, landing.body.font)
    assert.equal(tutorialBody.size, "16px")
    assert.equal(heading.font, landing.heading.font)
    assert(parseFloat(heading.size) >= 24 && parseFloat(heading.size) < 35)
    assert.equal(code.font, landing.code.font)
    assert.equal(code.size, "14px")
    assert.equal(code.lineHeight, landing.code.lineHeight)
    assert.equal(panel.background, landing.panel.background)
    assert.equal(panel.border, landing.panel.border)
    assert.equal(panel.radius, landing.panel.radius)
    assert.equal(header.background, landing.header.background)
    assert.equal(header.font, landing.header.font)
    assert.equal(header.size, landing.header.size)
    assert.equal(header.lineHeight, landing.header.lineHeight)
    assert.equal(headerPaint.title, landing.panel.background)
    assert(headerPaint.gradient.includes(landing.panel.background))
    assert(Math.abs(headerPaint.height - 44) < 0.5)

    const comparison = {
      width,
      body: tutorialBody,
      heading,
      code,
      panel,
      header,
      headerPaint,
      commonTokens: common,
      tokenColors: [...new Set(tokens.map((token) => token.color))],
      responsivePadding: await page
        .locator(".expressive-code")
        .first()
        .evaluate((node) => ({
          inline: getComputedStyle(node).getPropertyValue("--ec-codePadInl").trim(),
          block: getComputedStyle(node).getPropertyValue("--ec-codePadBlk").trim()
        }))
    }

    const copy = example.locator(".copy button")
    await expect(copy).toBeVisible()
    await context.grantPermissions(["clipboard-read", "clipboard-write"])
    await copy.click()
    assert((await page.evaluate(() => navigator.clipboard.readText())).includes("placeOrder"))

    const longCode = await page
      .locator(".expressive-code pre")
      .evaluateAll((nodes) => nodes.findIndex((node) => node.scrollWidth > node.clientWidth + 10))

    if (width < 800) {
      assert(longCode >= 0, "Long source has an intentional local scroller")
    }

    results.styleComparison.push({ ...comparison, localCodeScrollTested: longCode >= 0 })

    if (longCode >= 0) {
      const scrollable = page.locator(".expressive-code pre").nth(longCode)
      await scrollable.focus()
      await expect(scrollable).toBeFocused()
      await page.keyboard.press("ArrowRight")
      await expect.poll(() => scrollable.evaluate((node) => node.scrollLeft)).toBeGreaterThan(0)
    }

    const routes: string[] = []

    for (const path of [
      "/docs",
      "/docs/start/tutorial",
      "/docs/start/why-background-jobs",
      "/docs/reference/definitions",
      "/docs/reference/postgresql",
      "/docs/execution/workers",
      "/docs/persistence/postgresql",
      "/docs/persistence/drizzle"
    ]) {
      await page.goto(origin + path)

      if (path === "/docs/start/tutorial") {
        await page.waitForURL(origin + "/docs", { waitUntil: "domcontentloaded" })
      }

      await expect(page.locator("h1")).toBeVisible()
      assert.equal((await page.locator("body").evaluate(typography)).background, "rgb(23, 23, 25)")

      assert.equal(
        await page
          .locator("body")
          .evaluate(
            (node) =>
              node.textContent.includes("Durable by design") ||
              node.textContent.includes("Effect-native. PostgreSQL-backed.")
          ),
        false
      )

      await expect(page.locator(".ej-nav-intro, .ej-nav-footer")).toHaveCount(0)
      await overflow()

      assert(
        await page
          .locator(".expressive-code pre > code")
          .evaluateAll((nodes) => nodes.every((node) => parseFloat(getComputedStyle(node).fontSize) >= 14))
      )

      assert.equal(
        await page.locator(".ej-header").evaluate((node) => getComputedStyle(node).display),
        "flex"
      )

      assert.equal(
        await page.locator(".ej-wordmark").evaluate((node) => getComputedStyle(node).textDecorationLine),
        "none"
      )

      if (path === "/docs") {
        const check = await SharedStyles.inspect(
          page,
          output,
          resolve(docsEvidence, `${width}-docs-shared-disabled.png`)
        )

        await page.screenshot({ path: resolve(docsEvidence, `${width}-docs.png`), fullPage: true })
        await expect(page.locator("button[data-open-modal]")).toBeEnabled()
        await page.keyboard.press("Control+k")
        await expect(page.locator("site-search dialog")).toBeVisible()
        await page.locator(".pagefind-ui__search-input").fill("transaction")

        await expect(page.locator(".pagefind-ui__result-link").first()).toBeVisible({
          timeout: 15000
        })

        await page.keyboard.press("Escape")
        await expect(page.locator("site-search dialog")).toBeHidden()
        checks.push({ ...check, width, path, routes, searchUnderEmittedCsp: true })
      }

      if (path.includes("/start/")) {
        const illustration = page.locator("job-visual").first()
        await illustration.scrollIntoViewIfNeeded()
        await expect(illustration).not.toHaveAttribute("data-step", "final")
        await expect(illustration.locator("svg").first()).toHaveCSS("display", "block")

        await page.screenshot({
          path: resolve(docsEvidence, `${width}-${basename(path)}.png`),
          fullPage: true
        })
      }

      if (path === "/docs/start/tutorial") {
        const visual = page.locator("job-visual").first()
        await visual.scrollIntoViewIfNeeded()
        await expect(visual).not.toHaveAttribute("data-step", "final")

        assert(
          await visual
            .locator("code")
            .evaluateAll((nodes) => nodes.every((node) => parseFloat(getComputedStyle(node).fontSize) >= 14))
        )

        await shot("tutorial-illustration", visual)

        for (const diagram of await page.locator("job-visual").all()) {
          await diagram.scrollIntoViewIfNeeded()
          await expect(diagram).not.toHaveAttribute("data-step", "final")
          await diagram.locator('[data-action="reset"]').click()

          for (let step = 0; step < 12; step++) {
            const overflowNodes = await diagram.locator("div[data-node], .jv-row").evaluateAll((nodes) =>
              nodes
                .filter((node) => node.scrollWidth > node.clientWidth + 1)
                .map((node) => ({
                  role: node.dataset["node"] ?? "row",
                  client: node.clientWidth,
                  scroll: node.scrollWidth,
                  text: node.textContent
                }))
            )

            assert.deepEqual(overflowNodes, [], "Illustration values stay readable at every inspected stage")
            await overflow()

            if (await diagram.locator('[data-action="step"]').isDisabled()) {
              break
            }

            await diagram.locator('[data-action="step"]').click()
          }

          await expect(diagram.locator('[data-action="step"]')).toBeDisabled()
          const visual = await diagram.getAttribute("data-job-visual")
          assert(visual, "Missing tutorial diagram name")
          await shot(`tutorial-${visual}-final`, diagram)
        }
      }

      results.routes.push({
        width,
        path,
        title: await page.locator("h1").innerText(),
        expressiveCodeBlocks: await page.locator(".expressive-code").count(),
        codeOverflows: await page
          .locator(".expressive-code pre")
          .evaluateAll((nodes) => nodes.filter((node) => node.scrollWidth > node.clientWidth).length)
      })

      routes.push(path)
      results.violations.push(...(await page.evaluate(() => window.landingViolations)))
    }

    await page.goto(origin + "/docs/reference/definitions")

    if (width === 1440) {
      await page.locator('.right-sidebar starlight-toc a[href="#jobs"]').click()
      await expect(page).toHaveURL(origin + "/docs/reference/definitions#jobs")
    } else {
      await page.locator("mobile-starlight-toc summary").click()
      await page.locator('mobile-starlight-toc a[href="#jobs"]').click()
      await expect(page).toHaveURL(origin + "/docs/reference/definitions#jobs")
    }

    await shot("definitions-section", null, false)
    await page.goto(origin + "/docs/reference/definitions")

    if (width !== 1440) {
      await page.locator("mobile-starlight-toc summary").click()
    }

    const keyboardToc = page.locator(
      `${width === 1440 ? ".right-sidebar starlight-toc" : "mobile-starlight-toc"} a[href="#policy"]`
    )

    await keyboardToc.focus()
    await page.keyboard.press("Enter")
    await expect(page).toHaveURL(origin + "/docs/reference/definitions#policy")
    await shot("definitions-keyboard-section", null, false)
    await context.close()
  }

  for (const width of before ? [] : [1440, 390, 320]) {
    const context = await browser.newContext({
      javaScriptEnabled: false,
      viewport: { width, height: 1000 },
      colorScheme: "light"
    })

    const page = await context.newPage()

    for (const path of ["/docs", "/docs/reference/definitions", "/docs/start/tutorial"]) {
      await page.goto(origin + path)
      await expect(page.locator("h1")).toBeVisible()
      assert.equal((await page.locator("body").evaluate(typography)).background, "rgb(23, 23, 25)")
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))

      await expect(page.locator('.ej-nav-group a[href="/docs/reference/modules"]')).toHaveText(
        "Public modules"
      )

      if (path === "/docs/reference/definitions") {
        await expect(page.locator('.ej-nav-group a[aria-current="page"]')).toHaveAttribute("href", path)
      }
    }

    await context.close()
  }

  assert.deepEqual(results.errors, [])
  assert.deepEqual(results.violations, [])

  if (preservation) {
    assert.equal(ownerScreenshots.length, 2)
    results.ownerPreservation.status = "PASS"
  }

  results.status = before ? "F1_REPRODUCED" : "PASS"
} catch (error) {
  results.status = "FAILED"

  if (preservation) {
    results.ownerPreservation.status = "FAILED"
  }

  results.error = String(error instanceof Error ? error.stack : error)
  throw error
} finally {
  await server.close()
  results.serverStopped = true

  if (!before) {
    await writeFile(resolve(evidence, "results.json"), JSON.stringify(results, null, 2) + "\n")
  }

  await writeFile(
    resolve(docsEvidence, "docs.json"),
    JSON.stringify(
      {
        mode: before ? "REPRODUCE_F1" : "VERIFY_F1",
        output,
        indexSha256,
        port,
        checks,
        sharedAsset: checks[0]?.sharedAsset,
        errors: results.errors,
        violations: results.violations,
        chromium: results.chromium,
        serverStopped: results.serverStopped,
        status: results.status === "PASS" ? "F1_CORRECTED" : results.status,
        error: results.error
      },
      null,
      2
    ) + "\n"
  )
}

console.log(
  before
    ? "F1_REPRODUCED: shared stylesheet positive control"
    : `PASS: portable docs/current-landing styles, dedicated definitions/current nav, 1440/390/320 reading/search/TOC, noJS/reduced/CSP, F1 negative control; owner preservation ${results.ownerPreservation.status}; server stopped.`
)
