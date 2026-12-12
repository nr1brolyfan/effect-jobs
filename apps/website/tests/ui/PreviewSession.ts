import assert from "node:assert/strict"
import { createRequire } from "node:module"
import { resolve } from "node:path"
import { Schema } from "effect"
import { JobPage } from "@effect-jobs/playground-contracts/Jobs"
import {
  ScenarioCommand,
  ScenarioResult
} from "@effect-jobs/playground-contracts/Scenarios"
// Run against an explicitly started disposable HTTP preview, never a hosted instance.

assert(
  process.env.PLAYGROUND_PREVIEW_ORIGIN,
  "Expected an owned disposable preview origin"
)
const origin = new URL(process.env.PLAYGROUND_PREVIEW_ORIGIN)
assert.equal(origin.protocol, "http:")
assert.equal(origin.hostname, "127.0.0.1")
assert(
  origin.port && origin.href === `${origin.origin}/`,
  "Expected a bare loopback origin with a port"
)
const require = createRequire(
  resolve(process.env.UI_PLAYWRIGHT_PACKAGE ?? "apps/playground-worker/package.json")
)
const { chromium, expect } =
  require("@playwright/test") as typeof import("@playwright/test")
const browser = await chromium.launch({ headless: true })
let checks: string[]
try {
  const context = await browser.newContext()
  const page = await context.newPage()
  page.setDefaultTimeout(10_000)
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  const connected = () =>
    page.locator('.connection-status[data-connection="connected"]').waitFor()
  const strict = { onExcessProperty: "error" } as const
  await page.goto(new URL("/jobs", origin).href)
  await connected()
  const name = `playground-local-${origin.port}`
  const credential = (await context.cookies()).find((cookie) => cookie.name === name)
  assert(credential?.httpOnly)
  assert.equal(credential.secure, false)
  await page.reload()
  await connected()
  assert(
    (await context.cookies()).find((cookie) => cookie.name === name)?.value ===
      credential.value,
    "Valid credential changed on reload"
  )
  // Keep the real CSRF cookie but replace the credential with a previous DB's invalid token.
  await context.addCookies([{ ...credential, value: "obsolete-preview-credential" }])
  const [list] = await Promise.all([
    page.waitForResponse(
      (response) =>
        response.status() === 200 &&
        new URL(response.url()).pathname === "/api/jobs" &&
        response.request().method() === "GET"
    ),
    page.reload()
  ])
  const before = Schema.decodeUnknownSync(JobPage)(await list.json(), strict)
  assert.equal(
    before.nextCursor,
    null,
    "The disposable sandbox must fit on one page before submission"
  )
  await connected()
  const recovered = (await context.cookies()).find((cookie) => cookie.name === name)
  assert(
    recovered?.httpOnly &&
      !recovered.secure &&
      recovered.value !== "obsolete-preview-credential" &&
      recovered.value !== credential.value,
    "Obsolete credential did not get replaced by a new local credential"
  )
  const previousIds = new Set(before.items.map((job) => job.jobId))
  await page.getByRole("button", { name: "Create jobs", exact: true }).click()
  await page.getByLabel("Fake provider behavior").selectOption("success")
  await page.getByLabel("Jobs (1–10)").fill("3")
  const [response] = await Promise.all([
    page.waitForResponse(
      (response) =>
        response.url() === new URL("/api/scenarios", origin).href &&
        response.request().method() === "POST"
    ),
    page.getByRole("button", { name: "Run scenario", exact: true }).click()
  ])
  assert.equal(response.status(), 200)
  const command = Schema.decodeUnknownSync(ScenarioCommand)(
    response.request().postDataJSON(),
    strict
  )
  const receipt = Schema.decodeUnknownSync(ScenarioResult)(await response.json(), strict)
  assert.equal(command.scenario, "success")
  assert.equal(command.count, 3)
  assert.deepEqual(command.sandbox, before.sandbox)
  assert.equal(receipt._tag, "Committed")
  assert.equal(receipt.requestId, command.requestId)
  assert.deepEqual(receipt.sandbox, command.sandbox)
  assert.equal(receipt.jobIds.length, command.count)
  assert.equal(new Set(receipt.jobIds).size, command.count)
  assert(
    !receipt.jobIds.some((id) => previousIds.has(id)),
    "Scenario returned an existing job"
  )
  await page.getByText(/Enqueue acknowledged for 3 job\(s\)/).waitFor()
  await Promise.all(
    receipt.jobIds.map((id) =>
      expect(
        page
          .getByRole("row")
          .filter({ has: page.getByRole("button", { name: id, exact: true }) })
          .getByRole("cell", { name: "Completed", exact: true })
      ).toBeVisible({ timeout: 20_000 })
    )
  )
  assert.deepEqual(errors, [])
  checks = [
    "HTTP without TLS exceptions",
    "port-scoped HttpOnly cookie",
    "valid session preserved",
    "obsolete credential recovered",
    "all three exact committed scenario job IDs rendered Completed"
  ]
  await context.close()
} finally {
  await browser.close()
}
console.log(JSON.stringify({ result: "PASS", checks }))
