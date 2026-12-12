import assert from "node:assert/strict"
import { mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { resolve } from "node:path"
import { createRequire } from "node:module"
import { createHash } from "node:crypto"
// Standalone tooling FFI; canonical Vite/StyleX build, complete retained browser oracle.
const { buildFixture, serve } = (await import(
  new URL("../../modernization/FixtureServer.ts", import.meta.url).href
)) as typeof import("../../modernization/FixtureServer.js")
const require = createRequire(resolve("apps/playground-worker/package.json"))
const { chromium, expect } =
  require("@playwright/test") as typeof import("@playwright/test")
const output = resolve(".toolchain/payload-evidence/browser")
await mkdir(output, { recursive: true })
await rm(resolve(output, "receipt.json"), { force: true })
const { script, css } = await buildFixture("apps/website/tests/ui/payload/Render.tsx")
const inputs = {
  entry: "apps/website/tests/ui/payload/Render.tsx",
  compiler: "canonical Vite"
}
const hash = (bytes: string | Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex")
const axe = await readFile(require.resolve("axe-core/axe.min.js"))
const errors: string[] = [],
  checks: string[] = []
const requests: Array<{
    method: string
    url: string
    headers: Record<string, string>
    body: string | null
  }> = [],
  logs: string[] = []
const note = "payload-browser-secret-synthetic"
const hex = (start: number) =>
  Array.from({ length: 32 }, (_, i) => (i + start).toString(16).padStart(2, "0")).join("")
const encryptionKey = hex(1)
const fingerprintKey = hex(101)
const wrongKey = "01".repeat(32)
const canaries = [note, encryptionKey, fingerprintKey, wrongKey]
declare global {
  interface Window {
    persisted: Array<{ key: string; value: string }>
    copied: string[]
    csp: string[]
    holdDecrypt: () => void
    decryptStarted: boolean
    releaseDecrypt: () => Promise<void>
    finishCopy: () => void
  }
}
await using scope = new AsyncDisposableStack()
{
  const server = await serve((req, res) => {
    res.setHeader("Cache-Control", "no-store")
    if (req.url === "/Payload.js" || req.url === "/axe.js") {
      res.setHeader("Content-Type", "text/javascript")
      res.end(req.url === "/axe.js" ? axe : script)
    } else if (req.url === "/Payload.css") {
      res.setHeader("Content-Type", "text/css")
      res.end(css)
    } else {
      res.setHeader("Content-Type", "text/html")
      res.setHeader(
        "Content-Security-Policy",
        "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'none'"
      )
      res.end(
        '<!doctype html><html lang="en"><head><title>Payload fixture</title><link rel="stylesheet" href="/Payload.css"></head><body><main id="fixture"></main><script type="module" src="/Payload.js"></script></body></html>'
      )
    }
  })
  scope.defer(server.close)
  const browser = await chromium.launch({
    headless: true,
    ...(process.env.UI_CHROMIUM_PATH
      ? { executablePath: process.env.UI_CHROMIUM_PATH }
      : {})
  })
  scope.defer(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
  page.setDefaultTimeout(5000)
  page.on("pageerror", (error) => errors.push(error.message))
  page.on("console", (message) => logs.push(message.text()))
  page.on("request", (request) =>
    requests.push({
      method: request.method(),
      url: request.url(),
      headers: request.headers(),
      body: request.postData()
    })
  )
  await page.addInitScript(() => {
    window.persisted = []
    window.copied = []
    window.csp = []
    const setItem = Object.getOwnPropertyDescriptor(Storage.prototype, "setItem")!
      .value as Storage["setItem"]
    Storage.prototype.setItem = function (key, value) {
      window.persisted.push({ key, value })
      setItem.call(this, key, value)
    }
    Object.defineProperty(navigator, "clipboard", {
      value: {
        writeText: async (text: string) => {
          window.copied.push(text)
        }
      }
    })
    document.addEventListener("securitypolicyviolation", (event) =>
      window.csp.push(event.violatedDirective)
    )
    const original = crypto.subtle.decrypt.bind(crypto.subtle)
    window.holdDecrypt = () => {
      window.decryptStarted = false
      crypto.subtle.decrypt = (...args) => {
        window.decryptStarted = true
        return new Promise((resolve, reject) => {
          window.releaseDecrypt = async () => {
            crypto.subtle.decrypt = original
            try {
              resolve(await original(...args))
            } catch (error) {
              reject(error)
              throw error
            }
          }
        })
      }
    }
  })
  await page.goto(server.origin)
  const plain = page.getByLabel("Readable payload")
  const unlock = async () => {
    await page.getByLabel("Demo unlock code").fill("123")
    await page.getByRole("button", { name: "Unlock locally", exact: true }).click()
    await expect(plain).toContainText(note)
  }
  const locked = async () => {
    await expect(plain).toHaveCount(0)
  }
  const afterPaint = () =>
    page.evaluate(
      () =>
        new Promise<void>((done) =>
          requestAnimationFrame(() => requestAnimationFrame(() => done()))
        )
    )
  await expect(page.getByText(/Synthetic demo data only/)).toHaveCount(0)
  await expect(page.getByLabel("Demo unlock code")).toHaveAttribute(
    "placeholder",
    "Demo code: 123"
  )
  await expect(page.locator("details")).toHaveCount(0)
  await expect(page.getByText(/Shape validation does not verify/)).toHaveCount(0)
  await expect(
    page.getByText(/Schema 1 · Valid|^Encoded JSON$|Readable JSON ·/)
  ).toHaveCount(0)
  await page.getByLabel("Demo unlock code").fill("321")
  await page.getByRole("button", { name: "Unlock locally", exact: true }).click()
  await expect(page.getByRole("status")).toContainText("authentication failed")
  await locked()
  await unlock()
  await expect(page.getByLabel("Demo unlock code")).toHaveValue("")
  await expect(page.getByRole("status")).toContainText("verified locally")
  await expect(page.locator('section[aria-label="Job payload"] pre')).toHaveCount(1)
  await expect(plain).toContainText('"sandboxId": "fixture-sandbox"')
  await expect(plain).toContainText('"behavior": "success"')
  await expect(plain).toContainText('"document": {')
  await expect(plain).not.toContainText('"ciphertext"')
  const copyDisplayed = async () => {
    const before = await page.evaluate(() => window.copied.length)
    const displayed = await page
      .locator('section[aria-label="Job payload"] pre')
      .textContent()
    await page.getByRole("button", { name: "Copy payload", exact: true }).click()
    await expect(page.getByRole("status")).toHaveText("Payload copied.")
    assert.equal(await page.evaluate(() => window.copied.length), before + 1)
    assert.equal(await page.evaluate(() => window.copied.at(-1)!), displayed)
  }
  await copyDisplayed()
  assert.ok((await page.evaluate(() => window.copied.at(-1)!)).includes(note))
  await page.getByRole("button", { name: "Relock", exact: true }).click()
  await copyDisplayed()
  assert.ok(
    JSON.parse(await page.evaluate(() => window.copied.at(-1)!)).document.ciphertext
  )
  await page.getByRole("button", { name: "Change mode", exact: true }).click()
  await locked()
  await unlock()
  await copyDisplayed()
  checks.push(
    "synthetic displayed JSON copying in both modes; encoded after relock; no explanatory hint DOM"
  )
  for (const action of ["Relock", "Change mode", "Change generation", "Change job"]) {
    if ((await plain.count()) === 0) {
      await unlock()
    }
    await page.getByRole("button", { name: action, exact: true }).click()
    await locked()
    await expect(page.getByLabel("Encoded payload")).toContainText("ciphertext")
    await expect(page.getByLabel("Demo unlock code")).toHaveValue("")
    await copyDisplayed()
  }
  for (const event of ["pagehide", "popstate"]) {
    await unlock()
    await page.evaluate((name) => window.dispatchEvent(new Event(name)), event)
    await locked()
  }
  for (const action of ["Close fixture", "Expire fixture"]) {
    await unlock()
    await page.getByRole("button", { name: action, exact: true }).click()
    await locked()
    await page.getByRole("button", { name: "Open fixture", exact: true }).click()
    await locked()
  }
  checks.push(
    "StrictMode close/unmount/expiry integration signal, mode, generation, job, pagehide, popstate relock"
  )
  for (const action of ["Relock", "Close fixture", "Change generation", "Change mode"]) {
    await page.evaluate(() => window.holdDecrypt())
    await page.getByLabel("Demo unlock code").fill("123")
    await page.getByRole("button", { name: "Unlock locally", exact: true }).click()
    await expect.poll(() => page.evaluate(() => window.decryptStarted)).toBe(true)
    await page.getByRole("button", { name: action, exact: true }).click()
    await page.evaluate(() => window.releaseDecrypt())
    if (action === "Close fixture") {
      await page.getByRole("button", { name: "Open fixture", exact: true }).click()
    }
    await afterPaint()
    await locked()
    await expect(page.getByRole("status")).toContainText("Locked")
    await unlock()
    await page.getByRole("button", { name: "Relock", exact: true }).click()
  }
  checks.push(
    "held native decrypt completions after relock/close/generation/mode never republish plaintext; fresh unlock still works"
  )
  await page.getByRole("button", { name: "Tamper fixture" }).click()
  await page.getByLabel("Demo unlock code").fill("123")
  await page.getByRole("button", { name: "Unlock locally", exact: true }).click()
  await expect(page.getByRole("status")).toContainText("authentication failed")
  await locked()
  await page.getByRole("button", { name: "Unsupported fixture" }).click()
  await expect(page.getByText(/Unlock unavailable: unsupported/)).toBeVisible()
  await expect(
    page.getByRole("button", { name: "Unlock locally", exact: true })
  ).toHaveCount(0)
  await page.getByRole("button", { name: "Missing fixture" }).click()
  await expect(page.getByLabel("Payload unavailable: not stored.")).toHaveText("—")
  await expect(page.getByRole("button", { name: "Copy payload" })).toHaveCount(0)
  await page.getByRole("button", { name: "Compatible private fixture" }).click()
  const enc = page.getByLabel("Local encryption key (hex)")
  const fp = page.getByLabel("Local fingerprint key (hex)")
  for (const [encryption, fingerprint] of [
    [wrongKey, fingerprintKey],
    [encryptionKey, wrongKey]
  ] as const) {
    await enc.fill(encryption)
    await fp.fill(fingerprint)
    await page.getByRole("button", { name: "Unlock locally", exact: true }).click()
    await expect(page.getByRole("status")).toContainText("authentication failed")
    await locked()
    await expect(enc).toHaveValue("")
    await expect(fp).toHaveValue("")
  }
  await enc.fill(encryptionKey)
  await fp.fill(fingerprintKey)
  await page.getByRole("button", { name: "Unlock locally", exact: true }).click()
  await expect(plain).toContainText(note)
  if ((await page.getByRole("button", { name: "Copy payload" }).count()) === 0) {
    await page.getByRole("button", { name: "Change mode", exact: true }).click()
    await enc.fill(encryptionKey)
    await fp.fill(fingerprintKey)
    await page.getByRole("button", { name: "Unlock locally", exact: true }).click()
    await expect(plain).toContainText(note)
  }
  await page.getByRole("button", { name: "Copy payload", exact: true }).click()
  await expect(page.getByRole("status")).toHaveText("Payload copied.")
  assert.ok(
    JSON.parse(await page.evaluate(() => window.copied.at(-1)!)).document.ciphertext
  )
  assert.equal(
    await plain.evaluate((node) =>
      node.dispatchEvent(new ClipboardEvent("copy", { bubbles: true, cancelable: true }))
    ),
    false
  )
  checks.push(
    "real PrivateDocumentV1 keeps encoded-only button and blocks selection-copy after successful local decrypt"
  )
  await page.getByRole("button", { name: "Relock", exact: true }).click()
  await page.getByRole("button", { name: "Plain fixture" }).click()
  await expect(page.getByLabel("Encoded payload")).toContainText(
    "<script>never-execute</script>"
  )
  assert.equal(await page.locator("script").count(), 1)
  if ((await page.getByRole("button", { name: "Copy payload" }).count()) === 0) {
    await page.getByRole("button", { name: "Change mode", exact: true }).click()
  }
  await page.getByRole("button", { name: "Copy payload" }).click()
  assert.equal(JSON.parse(await page.evaluate(() => window.copied.at(-1)!)).value, 42)
  const tokenColors = await page
    .getByLabel("Encoded payload")
    .locator("span")
    .evaluateAll((nodes) => [
      ...new Set(nodes.map((node) => getComputedStyle(node).color))
    ])
  assert.ok(tokenColors.length >= 3)
  checks.push(
    "tamper/unsupported/missing remain locked; each private key independently required; escaped JSON, compiled syntax colors and unencrypted copy"
  )
  await page.getByRole("button", { name: "Open fixture", exact: true }).click()
  await unlock()
  await page.evaluate(() => {
    navigator.clipboard.writeText = () => Promise.reject(new Error("denied"))
  })
  await page.getByRole("button", { name: "Copy payload", exact: true }).click()
  await expect(page.getByRole("status")).toHaveText("Clipboard unavailable.")
  await page.evaluate(() => {
    navigator.clipboard.writeText = () =>
      new Promise((resolve) => {
        window.finishCopy = resolve
      })
  })
  await page.getByRole("button", { name: "Copy payload", exact: true }).click()
  await expect(page.getByRole("status")).toHaveText("Copying payload…")
  await expect(
    page.getByRole("button", { name: "Copy payload", exact: true })
  ).toBeDisabled()
  await page.getByRole("button", { name: "Relock", exact: true }).click()
  await page.evaluate(() => window.finishCopy())
  await afterPaint()
  await expect(page.getByRole("status")).toHaveText("Locked.")
  checks.push(
    "accessible honest asynchronous clipboard failure/pending feedback; relock revokes stale completion"
  )
  await unlock()
  await page.addScriptTag({ url: "/axe.js" })
  const audit = async () =>
    assert.deepEqual(
      await page.evaluate(async () =>
        (
          await window.axe.run(document, {
            runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21aa"] }
          })
        ).violations.map((violation) => violation.id)
      ),
      []
    )
  await audit()
  const borders = await page
    .locator(
      'section[aria-label="Job payload"], section[aria-label="Job payload"] pre, section[aria-label="Job payload"] dl'
    )
    .evaluateAll((nodes) =>
      nodes.map((node) => {
        const style = getComputedStyle(node)
        return {
          width: style.borderTopWidth,
          style: style.borderTopStyle,
          color: style.borderTopColor
        }
      })
    )
  assert.equal(borders.length, 2)
  assert.ok(
    borders.every(
      (border) =>
        border.width === "1px" &&
        border.style === "solid" &&
        border.color === "rgb(55, 68, 49)"
    )
  )
  assert.equal(
    await page
      .locator(
        'section[aria-label="Job payload"] [style], section[aria-label="Job payload"][style]'
      )
      .count(),
    0
  )
  await page.screenshot({ path: resolve(output, "desktop.png"), fullPage: true })
  await page.setViewportSize({ width: 390, height: 844 })
  await audit()
  assert.equal(
    await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
    true
  )
  await page.screenshot({ path: resolve(output, "mobile.png"), fullPage: true })
  assert.deepEqual(await page.evaluate(() => window.persisted), [])
  assert.equal(await page.evaluate(() => localStorage.length + sessionStorage.length), 0)
  assert.deepEqual(await page.evaluate(() => window.csp), [])
  assert.equal(await page.locator("style").count(), 0)
  assert(requests.some((request) => new URL(request.url).pathname === "/Payload.js"))
  assert(requests.every((request) => request.method === "GET" && request.body === null))
  const historyState = await page.evaluate(() => JSON.stringify(history.state))
  for (const [sink, data] of Object.entries({ requests, logs, historyState })) {
    assert(
      canaries.every((canary) => !JSON.stringify(data).includes(canary)),
      `Payload or private key in ${sink}`
    )
  }
  assert.deepEqual(errors, [])
  checks.push(
    "desktop/mobile axe, overflow and extracted CSS/CSP; no DOM storage writes or residual entries; no fixture note or private-key canaries in observed HTTP requests, console or current history state"
  )
  const browserVersion = browser.version()
  await scope.disposeAsync()
  await writeFile(
    resolve(output, "receipt.json"),
    JSON.stringify(
      {
        result: "PASS",
        scope:
          "isolated component with synthetic test detail; not recorded PG demo qualification",
        inputs,
        scriptSha256: hash(script),
        cssSha256: hash(css),
        browser: browserVersion,
        checks,
        errors
      },
      null,
      2
    ) + "\n"
  )
  console.log(JSON.stringify({ result: "PASS", checks, browser: browserVersion }))
}
