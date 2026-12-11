import assert from "node:assert/strict"
import { createRequire } from "node:module"
import { createHash } from "node:crypto"
import { readFileSync, readdirSync, mkdirSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
// Finite browser qualification of the live, immutable corrected preview.
const { extractRegion, addedLines } = (await import(
  new URL("../../src/components/docs/ExtractExample.ts", import.meta.url).href
)) as typeof import("../../src/components/docs/ExtractExample.js")

const root = resolve(import.meta.dirname, "../../../..")
const require = createRequire(join(root, "apps/playground-worker/package.json"))
const { chromium, expect } =
  require("@playwright/test") as typeof import("@playwright/test")
const origin = process.env.DOCS_CORRECTIONS_URL
assert(origin, "DOCS_CORRECTIONS_URL must identify the served candidate")
const output = resolve(
  root,
  process.env.DOCS_CORRECTIONS_EVIDENCE ?? ".toolchain/corrections-browser"
)
mkdirSync(output, { recursive: true })
const built = join(root, "apps/website/dist/site")
const hash = (bytes: string | Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex")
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
  intro: Array<
    { width: number; javaScript: boolean } & Awaited<ReturnType<typeof inspectIntro>>
  >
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
  const list = page
    .locator(".sl-markdown-content > ol")
    .filter({ hasText: "Dual-write problem" })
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
  const geometry = await list.evaluate((element) => ({
    overflow: document.documentElement.scrollWidth > innerWidth,
    items: [...element.children].map((item) => {
      const heading = item.querySelector("strong")
      const paragraph = item.querySelector("p:nth-of-type(2)")
      const h = heading!.getBoundingClientRect(),
        p = paragraph!.getBoundingClientRect()
      const style = getComputedStyle(paragraph!)
      return {
        top: h.top,
        headingBottom: h.bottom,
        proseTop: p.top,
        bottom: p.bottom,
        whiteSpace: style.whiteSpace,
        textWrap: style.textWrap,
        breaks: paragraph!.querySelectorAll("br").length
      }
    }),
    followsCode: Boolean(
      element
        .parentElement!.querySelector('.expressive-code:has(pre[data-language="ts"])')!
        .compareDocumentPosition(element) & Node.DOCUMENT_POSITION_FOLLOWING
    )
  }))
  assert.equal(geometry.overflow, false)
  assert.equal(geometry.followsCode, true, "problems follow the checked example")
  for (const [index, item] of geometry.items.entries()) {
    assert(item.proseTop >= item.headingBottom)
    if (index) {
      assert(item.top > geometry.items[index - 1]!.bottom, "separated problems")
    }
    assert.equal(item.whiteSpace, "normal")
    assert.equal(item.textWrap, "wrap")
    assert.equal(item.breaks, 0)
  }
  const article = (await page.locator(".sl-markdown-content").innerText()).replace(
    /\s+/g,
    " "
  )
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
  assert.equal(new URL(navigation.url()).pathname.replace(/\/$/, ""), "/docs")
  await expect(navigation.getByRole("heading", { level: 1 })).toHaveText(
    "Getting Started"
  )
  const headings = await navigation.locator(".sl-markdown-content h2").allTextContents()
  assert.deepEqual(headings.slice(0, 4), [
    "Overview",
    "Prerequisites",
    "Install",
    "Your first job"
  ])
  assert.deepEqual(
    headings.filter((h) => /^\d\./.test(h)).map((h) => Number(h[0])),
    [1, 2, 3, 4, 5, 6]
  )
  const firstCode = navigation
    .locator('.expressive-code:has(pre[data-language="ts"])')
    .first()
  await expect(firstCode).toContainText("apps/api/src/orders/Orders.ts")
  await expect(firstCode).toContainText("export const placeOrder")
  await expect(firstCode).toContainText("emails.sendOrderConfirmation(input.orderId)")
  await expect(firstCode).not.toContainText("WithoutJobs")
  const panels = navigation.locator(".expressive-code")
  await expect(
    navigation.getByRole("table").filter({
      has: navigation.getByRole("columnheader", { name: "Owner", exact: true })
    })
  ).toHaveCount(0)
  const invoiceHandler = panels
    .filter({ hasText: "export const InvoiceDeliveryHandlerLayer" })
    .first()
  const invoiceCode = (await invoiceHandler.locator(".ec-line .code").allTextContents())
    .map((line) => line.replaceAll("\u200b", "").replaceAll("\n", ""))
    .join("\n")
  assert(invoiceCode.includes("const emails = yield* TransactionalEmails\n\n"))
  assert.match(invoiceCode, /\n\n\s+if \(!invoice\)/)
  assert.match(invoiceCode, /}\n\n\s+yield\* emails/)
  assert(!invoiceCode.includes("yield* Mail"))
  const publicText = await navigation.locator(".sl-markdown-content").innerText()
  assert.equal(await navigation.locator(".ej-code-stage").count(), 0)
  assert(!publicText.includes("compares their checked request regions"))
  assert(!publicText.includes("Green lines with a + gutter"))
  assert(!publicText.includes("orders/application/"))
  assert(!publicText.includes("../../../../../packages/"))
  const contractPanel = panels.filter({ hasText: "export const OrdersQueue" }).first()
  assert.equal(
    await contractPanel.locator(".ec-line.ins").count(),
    0,
    "new contract is plain"
  )
  // Keep the original golden inventory immutable. The contract-first migration
  // has its own versioned inventory and retains exact historical source regions.
  const originalStages = JSON.parse(
    readFileSync(join(root, "apps/website/tests/order-tutorial/CodeStages.json"), "utf8")
  )
  const migration = JSON.parse(
    readFileSync(
      join(root, "apps/website/tests/order-tutorial/CodeStages.v2.json"),
      "utf8"
    )
  )
  assert.equal(migration.stages.length, originalStages.length)
  for (const [index, stage] of migration.stages.entries()) {
    const original = originalStages[index]
    assert.equal(stage.sourcePath, original.sourcePath)
    assert.equal(stage.beforeSourcePath, original.beforeSourcePath)
    assert.equal(stage.role, original.role)
    assert.equal(hash(stage.historicalBefore), original.beforeSha256)
    assert.equal(hash(stage.historicalAfter), original.afterSha256)
    assert.deepEqual(
      addedLines(stage.historicalBefore, stage.historicalAfter),
      original.added
    )
  }
  const stages = JSON.parse(
    readFileSync(
      join(root, "apps/website/tests/order-tutorial/CodeStages.v3.json"),
      "utf8"
    )
  )
  const canonical = (path: string, region?: string) =>
    extractRegion(
      readFileSync(join(root, "apps/website/examples/docs", path), "utf8"),
      region
    )
  const markedPanels = panels.filter({ has: navigation.locator(".ec-line.ins") })
  assert.equal(await markedPanels.count(), stages.length)
  for (const [index, stage] of stages.entries()) {
    const before = canonical(stage.beforeSourcePath, stage.beforeRegion)
    const after =
      canonical(stage.sourcePath, stage.region) +
      (stage.appendRegion ? "\n\n" + canonical(stage.sourcePath, stage.appendRegion) : "")
    assert.equal(hash(before), stage.beforeSha256)
    assert.equal(hash(after), stage.afterSha256)
    assert.deepEqual(
      addedLines(before, after),
      stage.added,
      "independently frozen line inventory"
    )
    const panel = markedPanels.nth(index)
    await expect(panel.locator(".title")).toHaveText(
      stage.sourcePath.replace(/^orders\//, "")
    )
    const rendered = await panel.locator(".ec-line").evaluateAll((lines) =>
      lines.map((line, i) => ({
        number: i + 1,
        inserted: line.classList.contains("ins"),
        text: line
          .querySelector(".code")!
          .textContent!.replaceAll("\u200b", "")
          .replaceAll("\n", "")
      }))
    )
    assert.equal(rendered.map((line) => line.text).join("\n"), after)
    assert.deepEqual(
      rendered.filter((line) => line.inserted).map((line) => line.number),
      stage.added
    )
    await panel.getByRole("button", { name: "Copy to clipboard" }).click()
    assert.equal(await navigation.evaluate(() => navigator.clipboard.readText()), after)
  }
  for (const name of ["SendConfirmation.ts", "CreateInvoice.ts", "SendInvoice.ts"]) {
    assert.equal(
      await panels.filter({ hasText: name }).locator(".ec-line.ins").count(),
      0,
      "new worker files plain"
    )
  }
  receipt.codeStages = stages
  const initialContract = await contractPanel.innerText()
  const article = (await navigation.locator(".sl-markdown-content").innerText()).replace(
    /\s+/g,
    " "
  )
  assert(
    article.indexOf("emails.sendOrderConfirmation(input.orderId)") <
      article.indexOf("detached in-process")
  )
  assert(
    article.indexOf("detached in-process") < article.indexOf("export const OrdersQueue")
  )
  const createPanel = panels
    .filter({ hasText: /PlaceOrder\.enqueue\(\{\s+slot: "send-confirmation"/ })
    .first()
  const createCode = await createPanel.innerText()
  assert(createCode.includes("invoiceRequested: false"))
  assert.match(createCode, /PlaceOrder\.enqueue\(\{\s+slot: "send-confirmation"/)
  assert(
    !/onConflictDoNothing|matchesSubmission|OrderConflict|\.select\(/.test(createCode)
  )
  assert(
    article
      .replace(/\s+/g, " ")
      .includes("duplicate rejection, not idempotent response replay")
  )
  assert(initialContract.indexOf("JobQueue.make") < initialContract.indexOf("Job.make"))
  assert(
    initialContract.includes("export const OrderPolicy") &&
      !initialContract.includes("defaultPolicy:")
  )
  assert(initialContract.includes('"effect-jobs/JobQueue"'))
  assert.equal(await contractPanel.locator("xpath=ancestor::details").count(), 0)
  // Flat navigation, native accordions only inside the article.
  assert.equal(await navigation.locator(".ej-nav-group details").count(), 0)
  const panelText = () => navigation.locator(".expressive-code pre").allTextContents()
  const canonicalPanels = await panelText()
  for (const path of [
    "/docs/start/first-job",
    "/docs/start/first-job/",
    "/docs/start/tutorial/"
  ]) {
    await navigation.goto(origin + path)
    await expect(navigation).toHaveURL(/\/docs\/?$/)
    await expect(navigation.locator('[id="2-handle-the-job-in-the-worker"]')).toHaveCount(
      1
    )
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
        assert.equal(
          await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
          true
        )
        const marker = changed.locator(".ec-line.ins").first()
        const markerStyle = await marker.evaluate((line) => ({
          background: getComputedStyle(line).backgroundColor,
          indicator: getComputedStyle(line.querySelector(".code")!, "::before").content
        }))
        assert.notEqual(markerStyle.indicator, "none", "non-color addition indicator")
        const intro = await inspectIntro(page)
        const problems = page
          .locator(".sl-markdown-content > ol")
          .filter({ hasText: "Dual-write problem" })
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
        receipt.intro ??= []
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
        assert.equal(
          await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
          true
        )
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
      await expect(replayPanel).toContainText("AlreadyPresent")
      assert(
        (await replayPanel.locator(".code span[style]").count()) > 0,
        "syntax highlighting remains"
      )
      await page.context().grantPermissions(["clipboard-read", "clipboard-write"])
      await replayPanel.getByRole("button", { name: "Copy to clipboard" }).click()
      const copied = await page.evaluate(() => navigator.clipboard.readText())
      assert(copied.includes("replay.confirmation.jobId, first.confirmation.jobId"))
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
            .filter({ hasText: "export const OrdersQueue" })
            .first()
            .locator(".ec-line.ins")
            .count(),
          0
        )
        assert((await noJs.locator(".ec-line.ins").count()) > 0)
      }
      const summary = noJs
        .locator("summary")
        .filter({ hasText: "Matching replay returns" })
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
    "PASS: actual sidebar step 1, defined queue/policy, heading order, legacy aliases, exact served assets, keyboard/noJS details, copy/highlight, 24 screenshots"
  )
} finally {
  await browser.close()
  writeFileSync(join(output, "receipt.json"), JSON.stringify(receipt, null, 2) + "\n")
}
