import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { readFileSync, readdirSync, mkdirSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { chromium, expect } from "@playwright/test"
import { extractRegion, addedLines } from "../../src/components/docs/ExtractExample.ts"

// Finite browser qualification of the live, immutable corrected preview.
const root = resolve(import.meta.dirname, "../../../..")
const origin = process.env["DOCS_CORRECTIONS_URL"]
assert(origin, "DOCS_CORRECTIONS_URL must identify the served candidate")

const output = resolve(
  root,
  process.env["DOCS_CORRECTIONS_EVIDENCE"] ?? "apps/website/dist/evidence/corrections-browser"
)

mkdirSync(output, { recursive: true })
const built = join(root, "apps/website/dist/site")
const hash = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex")

const receipt: {
  origin: string
  served: Record<string, string>
  views: Array<{
    route: string
    width: number
    screenshots: string[]
    copy: boolean
    highlight: boolean
  }>
  details: Array<{ route: string; width: number; title: string | null; keyboard: string }>
  aliases: string[]
  codeStages?: unknown
  intro: Array<{ width: number; javaScript: boolean } & Awaited<ReturnType<typeof inspectIntro>>>
} = { origin, served: {}, views: [], details: [], aliases: [], intro: [] }

// Verify every asset, including search index and styles, rather than only the H1.
for (const file of readdirSync(built, { recursive: true, encoding: "utf8" }).filter(
  (file) => !file.endsWith("/") && /\.[^/]+$/.test(file)
)) {
  const local = readFileSync(join(built, file))
  // Keep the same deadline through headers and complete body consumption.
  const signal = AbortSignal.timeout(10_000)
  let served: Buffer

  try {
    const response: Response = await fetch(origin + "/" + file, { signal })
    assert.equal(response.status, 200)
    served = Buffer.from(await response.arrayBuffer())
  } catch (cause) {
    throw new Error(`Could not read served asset ${file}`, { cause })
  }

  assert.equal(hash(served), hash(local), file + ": exact served bytes")
  receipt.served[file] = hash(served)
}

const inspectIntro = async (page: import("@playwright/test").Page) => {
  const list = page.locator(".sl-markdown-content > ol").filter({ hasText: "Dual-write problem" })
  assert.equal(await list.locator(":scope > li").count(), 3)

  const names = [
    "Dual-write problem",
    "A slow provider means a long loading screen",
    "The request owns work that can wait"
  ]

  for (const [index, name] of names.entries()) {
    const item = list.locator(":scope > li").nth(index)
    await expect(item.locator("strong").filter({ hasText: name }).first()).toBeVisible()
    assert.equal(await item.locator("xpath=ancestor::details").count(), 0)
  }

  const text = (await list.innerText()).replace(/\s+/g, " ")

  for (const phrase of [
    "dual-write problem",
    "not one atomic operation",
    "application crashes between them",
    "email provider rejects the send",
    "Even a healthy provider can be slow",
    "already saved",
    "does not mean the order failed",
    "loading screen for many seconds",
    "poor checkout experience",
    "not immediate email delivery",
    "durable background work",
    "detached in-process task"
  ]) {
    assert(text.includes(phrase), phrase)
  }

  const geometry = await list.evaluate((element) => {
    const example = element.parentElement?.querySelector('.expressive-code:has(pre[data-language="ts"])')

    if (!example) {
      throw new Error("Missing TypeScript example beside the problem list")
    }

    return {
      overflow: document.documentElement.scrollWidth > innerWidth,
      items: [...element.children].map((item) => {
        const heading = item.querySelector("strong")
        const paragraph = item.querySelector("p:nth-of-type(2)")

        if (!heading || !paragraph) {
          throw new Error("Missing problem heading or description")
        }

        const h = heading.getBoundingClientRect()
        const p = paragraph.getBoundingClientRect()

        const style = getComputedStyle(paragraph)

        return {
          top: h.top,
          headingBottom: h.bottom,
          proseTop: p.top,
          bottom: p.bottom,
          whiteSpace: style.whiteSpace,
          textWrap: style.textWrap,
          breaks: paragraph.querySelectorAll("br").length
        }
      }),
      followsCode: Boolean(example.compareDocumentPosition(element) & Node.DOCUMENT_POSITION_FOLLOWING)
    }
  })

  assert.equal(geometry.overflow, false)
  assert.equal(geometry.followsCode, true, "problems follow the checked example")

  for (const [index, item] of geometry.items.entries()) {
    assert(item.proseTop >= item.headingBottom)

    if (index) {
      const previous = geometry.items[index - 1]
      assert(previous && item.top > previous.bottom, "separated problems")
    }

    assert.equal(item.whiteSpace, "normal")
    assert.equal(item.textWrap, "wrap")
    assert.equal(item.breaks, 0)
  }

  const article = (await page.locator(".sl-markdown-content").innerText()).replace(/\s+/g, " ")

  for (const phrase of [
    "one PostgreSQL transaction on the same client",
    "acknowledged commit",
    "worker makes the external call separately",
    "not the database and external email",
    "not exactly-once",
    "external idempotency and uncertain outcomes"
  ]) {
    assert(article.includes(phrase), phrase)
  }

  return geometry
}

const browser = await chromium.launch({ headless: true })

try {
  const navigation = await browser.newPage({ viewport: { width: 1440, height: 1000 } })
  await navigation.context().grantPermissions(["clipboard-read", "clipboard-write"])
  await navigation.goto(origin + "/docs")
  await navigation.getByRole("link", { name: "Getting Started", exact: true }).click()
  await navigation.waitForLoadState("domcontentloaded")
  assert.equal(new URL(navigation.url()).pathname.replace(/\/$/, ""), "/docs")
  await expect(navigation.getByRole("heading", { level: 1 })).toHaveText("Getting Started")
  const headings = await navigation.locator(".sl-markdown-content h2").allTextContents()
  assert.deepEqual(headings.slice(0, 4), ["Overview", "Prerequisites", "Install", "Your first job"])

  assert.deepEqual(
    headings.filter((h) => /^\d\./.test(h)).map((h) => Number(h[0])),
    [1, 2, 3, 4, 5, 6]
  )

  const firstCode = navigation.locator('.expressive-code:has(pre[data-language="ts"])').first()
  await expect(firstCode).toContainText("Inline.ts")
  await expect(firstCode).toContainText("export const placeOrder")
  await expect(firstCode).toContainText("yield* send(id)")
  await expect(firstCode).not.toContainText("WithoutJobs")
  const panels = navigation.locator(".expressive-code")

  await expect(
    navigation.getByRole("table").filter({
      has: navigation.getByRole("columnheader", { name: "Owner", exact: true })
    })
  ).toHaveCount(0)

  const contract = panels.filter({ hasText: "export const Confirm" }).first()
  await expect(contract.locator(".ec-line.ins")).toHaveCount(0)
  await expect(contract.locator("xpath=ancestor::details")).toHaveCount(0)
  const invoice = panels.filter({ hasText: "Invoice.handle" })
  await expect(invoice).toContainText("Deliver.submit")
  await expect(invoice).toContainText("Jobs.transaction")

  const stages = [
    ["Inline.ts", "request", "request", [1, 2, 3, 5, 6, 7, 8, 9, 11, 12, 13, 15, 16, 17, 19, 20]],
    ["PlaceOrder.ts", "request", "both", [1, 5, 8, 9, 10, 12, 16]]
  ] as const

  const marked = panels.filter({ has: navigation.locator(".ec-line.ins") })
  await expect(marked).toHaveCount(stages.length)

  const code = (name: string, region: string) =>
    extractRegion(readFileSync(join(root, "apps/website/examples/docs/orders", name), "utf8"), region)

  for (const [index, [beforeFile, beforeRegion, region, expectedLines]] of stages.entries()) {
    const before = code(beforeFile, beforeRegion)
    const after = code("PlaceOrder.ts", region)
    const panel = marked.nth(index)
    await expect(panel.locator(".title")).toHaveText("PlaceOrder.ts")

    const rendered = await panel.locator(".ec-line").evaluateAll((lines) =>
      lines.map((line, i) => {
        const code = line.querySelector(".code")

        if (!code) {
          throw new Error(`Missing code at line ${i + 1}`)
        }

        return {
          added: line.classList.contains("ins"),
          number: i + 1,
          text: code.textContent.replaceAll("\u200b", "").replaceAll("\n", "")
        }
      })
    )

    assert.equal(rendered.map((line) => line.text).join("\n"), after)
    assert.deepEqual(addedLines(before, after), expectedLines)

    assert.deepEqual(
      rendered.filter((line) => line.added).map((line) => line.number),
      expectedLines
    )

    await panel.getByRole("button", { name: "Copy to clipboard" }).click()
    assert.equal(await navigation.evaluate(() => navigator.clipboard.readText()), after)
  }

  receipt.codeStages = stages
  const article = await navigation.locator(".sl-markdown-content").innerText()
  assert(article.indexOf("yield* send(id)") < article.indexOf("detached in-process"))
  assert(article.indexOf("detached in-process") < article.indexOf("export const Confirm"))
  assert(article.includes("onConflictDoNothing"))
  assert(article.includes("OrderConflict"))
  assert(article.includes("create-only"))
  // Flat navigation, native accordions only inside the article.
  assert.equal(await navigation.locator(".ej-nav-group details").count(), 0)
  const panelText = () => navigation.locator(".expressive-code pre").allTextContents()
  const canonicalPanels = await panelText()

  for (const path of ["/docs/start/first-job", "/docs/start/first-job/", "/docs/start/tutorial/"]) {
    await navigation.goto(origin + path)
    // The static redirect changes the URL before the final article finishes parsing.
    await navigation.waitForURL(/\/docs\/?$/, { waitUntil: "domcontentloaded" })
    await expect(navigation.locator('[id="2-handle-the-job-in-the-worker"]')).toHaveCount(1)
    assert.deepEqual(await panelText(), canonicalPanels)
    receipt.aliases.push(path)
  }

  await navigation.close()

  for (const width of [1920, 1440, 1024, 390]) {
    for (const route of ["", "persistence/transactions"]) {
      const page = await browser.newPage({
        viewport: { width, height: width < 500 ? 844 : 1000 },
        reducedMotion: "reduce"
      })

      const errors: string[] = []
      page.on("pageerror", (error) => errors.push(error.message))
      const response = await page.goto(origin + "/docs/" + route)
      assert(response)
      assert.equal(response.status(), 200)
      await page.evaluate(() => document.fonts.ready)
      const title = (route || "getting-started").replaceAll("/", "-") + "-" + width

      if (!route) {
        const changed = page
          .locator(".expressive-code")
          .filter({ has: page.locator(".ec-line.ins") })
          .first()

        await changed.screenshot({ path: join(output, title + "-diff.png") })
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
        const marker = changed.locator(".ec-line.ins").first()

        const markerStyle = await marker.evaluate((line) => {
          const code = line.querySelector(".code")

          if (!code) {
            throw new Error("Missing code in highlighted line")
          }

          return {
            background: getComputedStyle(line).backgroundColor,
            indicator: getComputedStyle(code, "::before").content
          }
        })

        assert.notEqual(markerStyle.indicator, "none", "non-color addition indicator")
        const intro = await inspectIntro(page)
        const problems = page.locator(".sl-markdown-content > ol").filter({ hasText: "Dual-write problem" })
        const viewport = page.viewportSize()
        // Fit the complete list so fixed mobile chrome cannot cover its final lines.
        const bounds = await problems.boundingBox()
        assert(bounds && viewport)

        await page.setViewportSize({
          width,
          height: Math.max(viewport.height, Math.ceil(bounds.height) + 300)
        })

        await problems.screenshot({ path: join(output, title + "-problems.png") })
        await page.setViewportSize(viewport)
        receipt.intro.push({ width, javaScript: true, ...intro })
        await page.evaluate(() => scrollTo(0, 0))
      }

      await page.screenshot({ path: join(output, title + "-top.png") })

      const middle = page
        .locator(".sl-markdown-content h2")
        .filter({ hasText: route ? "Try replay" : "3. Add" })

      await middle.evaluate((element) => {
        element.scrollIntoView()
        scrollBy(0, -145)
      })

      await page.screenshot({ path: join(output, title + "-mid.png") })
      const summaries = page.locator(".sl-markdown-content details > summary")

      for (let i = 0; i < (await summaries.count()); i++) {
        const summary = summaries.nth(i)
        const details = summary.locator("..")
        assert.equal(await details.getAttribute("open"), null)
        await summary.focus()
        await expect(summary).toBeFocused()
        await page.keyboard.press("Enter")
        await expect(details).toHaveAttribute("open", "")
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
        await page.keyboard.press("Space")
        assert.equal(await details.getAttribute("open"), null)

        receipt.details.push({
          route,
          width,
          title: await summary.textContent(),
          keyboard: "Enter opens; Space closes"
        })
      }

      const replay = summaries.filter({ hasText: "Matching replay returns" })
      await replay.focus()
      await page.keyboard.press("Enter")
      const replayPanel = replay.locator("..").locator(".expressive-code")

      await replayPanel.evaluate((element) => {
        element.scrollIntoView()
        scrollBy(0, -145)
      })

      await expect(replayPanel).toContainText("first.id === repeated.id")
      assert((await replayPanel.locator(".code span[style]").count()) > 0, "syntax highlighting remains")
      await page.context().grantPermissions(["clipboard-read", "clipboard-write"])
      await replayPanel.getByRole("button", { name: "Copy to clipboard" }).click()
      const copied = await page.evaluate(() => navigator.clipboard.readText())
      assert(copied.includes("first.id === repeated.id"))
      await page.screenshot({ path: join(output, title + "-code.png") })
      assert.deepEqual(errors, [])

      receipt.views.push({
        route,
        width,
        screenshots: ["top", "mid", "code"],
        copy: true,
        highlight: true
      })

      await page.close()

      const noJs = await browser.newPage({
        javaScriptEnabled: false,
        viewport: { width, height: 1000 }
      })

      await noJs.goto(origin + "/docs/" + route)

      if (!route) {
        receipt.intro.push({ width, javaScript: false, ...(await inspectIntro(noJs)) })
        assert.equal(await noJs.locator(".ej-code-stage").count(), 0)

        assert.equal(
          await noJs
            .locator(".expressive-code")
            .filter({ hasText: "export const Confirm" })
            .first()
            .locator(".ec-line.ins")
            .count(),
          0
        )

        assert((await noJs.locator(".ec-line.ins").count()) > 0)
      }

      const summary = noJs.locator("summary").filter({ hasText: "Matching replay returns" })
      await summary.focus()
      await noJs.keyboard.press("Enter")
      await expect(summary.locator("..")).toHaveAttribute("open", "")
      await expect(summary.locator("..").locator(".expressive-code")).toBeVisible()
      await noJs.keyboard.press("Space")
      assert.equal(await summary.locator("..").getAttribute("open"), null)
      await noJs.close()
    }
  }

  console.log(
    "PASS: actual sidebar step 1, contract and invoice handoff, heading order, legacy aliases, exact served assets, keyboard/noJS details, copy/highlight, 24 screenshots"
  )
} finally {
  await browser.close()
  writeFileSync(join(output, "receipt.json"), JSON.stringify(receipt, null, 2) + "\n")
}
