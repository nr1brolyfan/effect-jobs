import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { resolve } from "node:path"
import { Effect } from "effect"
import * as Fixtures from "../../../../packages/playground-contracts/dist/Fixtures.js"
import type { JobDetail, JobSummary } from "../../../../packages/playground-contracts/dist/Jobs.js"
import * as Crypto from "../../../../packages/playground-contracts/dist/SyntheticCryptoFixture.js"
// Production Client.js + real crypto, synthetic HTTP fixtures. No stored-PG claim.
const require = createRequire(resolve("apps/playground-worker/package.json"))
const { chromium, expect } = require("@playwright/test") as typeof import("@playwright/test")

const { serve } = (await import(
  new URL("../modernization/FixtureServer.ts", import.meta.url).href
)) as typeof import("../modernization/FixtureServer.js")

const encodedDocument = await Effect.runPromise(
  Crypto.sealSyntheticDocument({
    subject: "demo-customer",
    tenant: "demo-tenant-a",
    note: "Synthetic browser integration fixture"
  })
)

const summary = {
  ...Fixtures.detail.job,
  catalog: Crypto.syntheticDocumentCatalog,
  state: "RetryScheduled",
  availableAt: Date.now() + 60_000,
  completedAt: null
} satisfies JobSummary

const detail = {
  ...Fixtures.detail,
  job: summary,
  history: {
    ...Fixtures.detail.history,
    nextCursor: "history-next",
    items: [{ _tag: "Snapshot", job: summary, observedAt: summary.updatedAt }]
  },
  related: { items: [], nextCursor: "related-next" },
  payload: {
    _tag: "Available",
    formatVersion: 1,
    catalog: summary.catalog,
    encoded: {
      sandbox: Fixtures.sandbox.ref,
      version: 1,
      seed: 123,
      sequence: 1,
      behavior: "success",
      actor: "demo-customer",
      tenant: "demo-tenant-a",
      order: "demo-order-a",
      document: encodedDocument
    },
    validation: "Valid",
    encryption: "SyntheticDocumentV1"
  }
} satisfies JobDetail

const script = readFileSync("apps/playground/dist/Client.js"),
  css = readFileSync("apps/playground/dist/Jobs.css")

const html =
  '<!doctype html><html lang="en"><head><title>Details integration</title><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/Jobs.css"></head><body><main id="jobs"></main><script type="module" src="/Client.js"></script></body></html>'

const requests: Array<{ url: URL; method: string | undefined }> = [],
  errors: string[] = []

await using scope = new AsyncDisposableStack()

const server = await serve((req, res) => {
  const url = new URL(req.url ?? "/", "http://localhost")
  requests.push({ url, method: req.method })
  res.setHeader("Cache-Control", "no-store")

  if (url.pathname === "/Client.js" || url.pathname === "/Jobs.css") {
    res.setHeader("Content-Type", url.pathname.endsWith("js") ? "text/javascript" : "text/css")
    res.end(url.pathname.endsWith("js") ? script : css)

    return
  }

  if (url.pathname === "/demo" || url.pathname.startsWith("/demo/jobs/")) {
    res.setHeader("Content-Type", "text/html")

    res.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; connect-src 'self'; script-src 'self'; style-src 'self'"
    )

    res.end(html)

    return
  }

  res.setHeader("Content-Type", "application/json")

  if (req.method !== "GET") {
    res.writeHead(405).end('{"code":"invalid-request"}')
  } else if (url.pathname === "/api/demo") {
    res.end(JSON.stringify({ ...Fixtures.sandbox, expiresAt: Date.now() + 120000 }))
  } else if (url.pathname === "/api/demo/jobs") {
    res.end(JSON.stringify({ ...Fixtures.page, items: [summary] }))
  } else if (url.pathname === "/api/demo/jobs/history" || url.pathname === "/api/demo/jobs/related") {
    const view = url.pathname.split("/").at(-1)
    assert.equal(url.searchParams.get("jobId"), summary.jobId)
    assert.equal(url.searchParams.get("generation"), String(detail.sandbox.generation))
    assert.equal(url.searchParams.get("sandboxId"), detail.sandbox.sandboxId)
    assert.equal(url.searchParams.get("cursor"), `${view}-next`)
    assert.equal(url.searchParams.get("limit"), "50")

    res.end(
      JSON.stringify(
        view === "history"
          ? { ...detail.history, items: [], nextCursor: null }
          : {
              items: [{ jobId: "other-job", state: "Completed", kind: "Redrive", sourceAvailable: true }],
              nextCursor: null
            }
      )
    )
  } else if (url.pathname === "/api/demo/jobs/detail") {
    if (
      url.searchParams.size !== 3 ||
      url.searchParams.get("sandboxId") !== detail.sandbox.sandboxId ||
      url.searchParams.get("generation") !== String(detail.sandbox.generation) ||
      url.searchParams.get("jobId") !== summary.jobId
    ) {
      res.writeHead(404).end('{"code":"not-found"}')

      return
    }

    res.end(JSON.stringify(detail))
  } else {
    res.writeHead(404)
    res.end('{"code":"not-found"}')
  }
})

scope.defer(server.close)
const browser = await chromium.launch({ headless: true })
scope.defer(() => browser.close())

{
  const query = new URLSearchParams({
    sandboxId: detail.sandbox.sandboxId,
    generation: String(detail.sandbox.generation),
    jobId: summary.jobId
  })

  // Prove the fixture distinguishes the wrong job, scope and generation.
  for (const [field, value] of [
    ["jobId", "another-job"],
    ["sandboxId", "another-sandbox"],
    ["generation", "2"]
  ] as const) {
    const wrong = new URLSearchParams(query)
    wrong.set(field, value)

    const denied = await fetch(`${server.origin}/api/demo/jobs/detail?${wrong}`, {
      signal: AbortSignal.timeout(5_000)
    })

    assert.equal(denied.status, 404)
    assert.deepEqual(await denied.json(), { code: "not-found" })
  }

  requests.length = 0

  for (const host of ["127.0.0.1", "localhost"]) {
    const context: import("@playwright/test").BrowserContext = await browser.newContext({
      permissions: ["clipboard-read", "clipboard-write"]
    })

    const page = await context.newPage()
    page.on("pageerror", (error) => errors.push(error.message))
    const origin = new URL(server.origin)
    origin.hostname = host
    const start = requests.length
    await page.clock.setFixedTime(new Date(summary.availableAt - 5_000))

    await page.goto(
      new URL(`/demo/jobs/${summary.jobId}?generation=${detail.sandbox.generation}`, origin).href
    )

    await expect(page.getByRole("heading", { name: "Job details", exact: true })).toBeVisible()
    await expect(page.getByLabel("Encoded payload", { exact: true })).toBeVisible()
    await expect(page.getByText("In 5s", { exact: true })).toBeVisible()

    await expect(
      page.locator(`time[datetime="${new Date(summary.availableAt).toISOString()}"]`)
    ).toBeVisible()

    await page.clock.setFixedTime(new Date(summary.availableAt))
    await expect(page.getByText("Eligible now · waiting for a worker", { exact: true })).toBeVisible()
    await page.getByRole("button", { name: "Next retained facts" }).click()
    await expect(page.getByText("No retained facts", { exact: true })).toBeVisible()
    await page.getByRole("button", { name: "First retained facts" }).click()
    await expect(page.getByText("Snapshot", { exact: true })).toBeVisible()
    await page.getByRole("button", { name: "Next related jobs" }).click()
    await expect(page.getByRole("button", { name: "Open related job other-job" })).toBeVisible()
    assert(!page.url().includes("-next"))

    assert(
      requests
        .slice(start)
        .some((request) => request.method === "GET" && request.url.pathname === "/api/demo/jobs/detail")
    )

    await expect(page.getByRole("region", { name: "Job payload" }).locator("pre")).toHaveCount(1)

    const copyDisplayed = async () => {
      const viewer = page.getByRole("region", { name: "Job payload" }).locator("pre")
      const text = await viewer.textContent()
      await page.getByRole("button", { name: "Copy payload", exact: true }).click()
      await expect(page.getByRole("status").filter({ hasText: "Payload copied." })).toBeVisible()
      assert.equal(await page.evaluate(() => navigator.clipboard.readText()), text)
      assert(text)

      return JSON.parse(text) as { document: { note: string }; order: string }
    }

    assert.deepEqual(await copyDisplayed(), detail.payload.encoded)
    await expect(page.locator("main summary")).toHaveText(["Identity & execution policy"])
    await page.getByLabel("Demo unlock code", { exact: true }).fill("000")
    await page.getByRole("button", { name: "Unlock locally", exact: true }).click()
    await expect(page.getByRole("status").filter({ hasText: "authentication failed" })).toBeVisible()
    await expect(page.getByLabel("Readable payload", { exact: true })).toHaveCount(0)
    assert.deepEqual(await copyDisplayed(), detail.payload.encoded)
    await page.getByLabel("Demo unlock code", { exact: true }).fill("123")
    await page.getByRole("button", { name: "Unlock locally", exact: true }).click()

    await expect(page.getByLabel("Readable payload", { exact: true })).toContainText(
      "Synthetic browser integration fixture"
    )

    await expect(page.getByLabel("Encoded payload", { exact: true })).toHaveCount(0)
    await expect(page.getByRole("region", { name: "Job payload" }).locator("pre")).toHaveCount(1)
    await expect(page.getByLabel("Readable payload", { exact: true })).toContainText("demo-order-a")
    const readable = await copyDisplayed()
    assert.equal(readable.document.note, "Synthetic browser integration fixture")
    assert.equal(readable.order, "demo-order-a")
    await page.getByRole("button", { name: "Relock", exact: true }).click()
    assert.deepEqual(await copyDisplayed(), detail.payload.encoded)
    assert.deepEqual(await page.evaluate(() => [localStorage.length, sessionStorage.length]), [0, 0])
    await page.getByRole("button", { name: "Back to jobs", exact: true }).click()
    await expect(page.locator(".job-list tr")).toHaveCount(1)
    await expect(page.getByLabel("Readable payload", { exact: true })).toHaveCount(0)
    await page.getByRole("button", { name: summary.jobId, exact: true }).click()
    await expect(page.getByRole("dialog")).toBeVisible()

    await expect(
      page.getByRole("dialog").getByText("Eligible now · waiting for a worker", { exact: true })
    ).toBeVisible()

    assert.deepEqual(await copyDisplayed(), detail.payload.encoded)
    await page.getByLabel("Demo unlock code", { exact: true }).fill("123")
    await page.getByRole("button", { name: "Unlock locally", exact: true }).click()
    await expect(page.getByLabel("Readable payload", { exact: true })).toBeVisible()
    assert.equal((await copyDisplayed()).document.note, "Synthetic browser integration fixture")
    await page.getByRole("button", { name: "Open full details", exact: true }).click()
    await expect(page.getByRole("heading", { name: "Job details", exact: true })).toBeVisible()
    await expect(page.getByLabel("Readable payload", { exact: true })).toHaveCount(0)
    await page.getByRole("button", { name: "Back to jobs", exact: true }).click()
    await expect(page.locator(".job-list tr")).toHaveCount(1)
    await expect(page.getByRole("button", { name: summary.jobId, exact: true })).toBeFocused()
    await page.setViewportSize({ width: 390, height: 844 })
    await page.getByRole("button", { name: summary.jobId, exact: true }).click()
    await expect(page.getByRole("dialog")).toBeVisible()
    await page.getByLabel("Demo unlock code", { exact: true }).fill("123")
    await page.getByRole("button", { name: "Unlock locally", exact: true }).click()
    await expect(page.getByLabel("Readable payload", { exact: true })).toBeVisible()
    await page.getByRole("button", { name: "Close job details", exact: true }).click()
    await expect(page.getByRole("dialog")).toHaveCount(0)
    await page.getByRole("button", { name: summary.jobId, exact: true }).click()
    await expect(page.getByLabel("Encoded payload", { exact: true })).toBeVisible()
    await expect(page.getByLabel("Readable payload", { exact: true })).toHaveCount(0)
    assert.deepEqual(await page.evaluate(() => [localStorage.length, sessionStorage.length]), [0, 0])
    await context.close()
  }

  assert.deepEqual(errors, [])

  const unexpected = requests.filter(
    (request) =>
      request.url.pathname.startsWith("/api/") &&
      (request.method !== "GET" ||
        ![
          "/api/demo",
          "/api/demo/jobs",
          "/api/demo/jobs/detail",
          "/api/demo/jobs/history",
          "/api/demo/jobs/related",
          "/api/demo/changes"
        ].includes(request.url.pathname))
  )

  assert.deepEqual(
    unexpected.map((request) => `${request.method} ${request.url.pathname}`),
    []
  )

  const browserVersion = browser.version()
  await scope.disposeAsync()

  console.log(
    JSON.stringify({
      result: "PASS",
      runtime: browserVersion,
      source: "production artifacts + synthetic HTTP; PG stored fixture and real worker NotTested",
      clientSha256: createHash("sha256").update(script).digest("hex"),
      cssSha256: createHash("sha256").update(css).digest("hex"),
      checks: [
        "nested demo direct link requires exact job, sandbox and generation; GET-only demo API",
        "code123 real crypto/wrong code; actual Clipboard API equals complete displayed JSON in locked/unlocked/relocked states, drawer/fullpage",
        "empty localStorage and sessionStorage after payload interactions",
        "Back/drawer/full/close relock",
        "post-layout return focus",
        "both loopback aliases",
        "mobile drawer",
        "zero browser errors/private requests"
      ]
    })
  )
}
