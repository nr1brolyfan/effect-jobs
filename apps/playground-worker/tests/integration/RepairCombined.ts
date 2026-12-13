// Foreground real PG/workerd/production browser slice; no HTTP fixture replacement.
import assert from "node:assert/strict"
import { writeFileSync } from "node:fs"
import { isDeepStrictEqual } from "node:util"
import * as Cookies from "@effect-jobs/playground-contracts/Cookies"
import * as Jobs from "@effect-jobs/playground-contracts/Jobs"
import { JobProblem, JobRepairResult } from "@effect-jobs/playground-contracts/Repairs"
import { SandboxView } from "@effect-jobs/playground-contracts/Sandbox"
import { SyntheticExportPayload } from "@effect-jobs/playground-contracts/ScenarioPayloads"
import {
  ScenarioResult,
  type ScenarioCommand,
  type ScenarioId
} from "@effect-jobs/playground-contracts/Scenarios"
import { chromium, expect, type Browser } from "@playwright/test"
import { Schema } from "effect"
import { JobId } from "effect-jobs/JobId"
import { JobState } from "effect-jobs/JobLifecycle"
import { Pool } from "pg"
import { readQualificationConfiguration } from "./Configuration.ts"
import { createLocal } from "./Local.ts"

declare global {
  interface Window {
    __repairDecrypt: {
      entered: boolean
      finished: boolean
      release: () => void
      original: SubtleCrypto["decrypt"]
    }
  }
}

const decodeJobs = Schema.decodeUnknownSync(Jobs.JobPage)
const decodeProblems = Schema.decodeUnknownSync(Jobs.JobProblemPage)
const decodeId = Schema.decodeUnknownSync(Schema.Struct({ id: JobId }))
const decodeProblem = Schema.decodeUnknownSync(Schema.Struct({ state: JobState, problem: JobProblem }))

const decodeRepair = Schema.decodeUnknownSync(
  Schema.Struct({ receipt: Schema.Struct({ result: JobRepairResult }) })
)

const decodePayload = Schema.decodeUnknownSync(Schema.Struct({ payload: Schema.instanceOf(Buffer) }))

const decodeExecutions = Schema.decodeUnknownSync(
  Schema.Array(Schema.Struct({ id: JobId, state: JobState, lifecycle_version: Schema.String }))
)

const isDocument = Schema.is(SyntheticExportPayload)

const directory = process.env.D6_RESOURCE_DIRECTORY
assert(directory)
const cfg = readQualificationConfiguration()
const pool = new Pool({ ...cfg, connectionTimeoutMillis: 2000, statement_timeout: 5000 })

const report: {
  checks: string[]
  failures: Array<{
    stage: string
    failureClass: string
    site?: string | undefined
    expected?: string
    activeElement?: unknown
  }>
  stage: string
  runtime?: { chromium: string }
  success: boolean
  currentSliceSuccess?: boolean
  inheritedFailure?: { receipt: string; stage: string }
  expiryMethod?: string
  failureClass?: string
  failureSite?: Array<string | undefined> | undefined
  sqlFailure?: ReturnType<typeof import("./RepairPg.js").safeFailure> | undefined
  servicesClosed?: boolean
} = { checks: [], failures: [], stage: "stored seed", success: false }

const remainingOnly = process.env.REPAIR_REMAINING_ONLY === "true"
const selectedGroups = process.env.REPAIR_BROWSER_GROUP?.split(",").map((group) => group.trim())
const matched = new Set<string>()
const missingOnly = process.env.REPAIR_MISSING_ONLY === "true"
let local: Awaited<ReturnType<typeof createLocal>> | undefined
let publicLocal: typeof local
let browser: Browser | undefined
let safeFailure: typeof import("./RepairPg.js").safeFailure | undefined

try {
  if (selectedGroups) {
    assert(remainingOnly && selectedGroups.every(Boolean), "Expected remaining browser group names")
  }

  assert(!(missingOnly && remainingOnly), "Select one repair continuation")
  process.env.REPAIR_PREPARE_ONLY = "true"
  const runtime: typeof import("./RepairPg.js") = await import(`${directory}/RepairPg.mjs`)
  const { prepareRecorded } = runtime
  safeFailure = runtime.safeFailure
  const sandbox = await prepareRecorded()

  const query = async (sql: string, values: unknown[] = []): Promise<unknown[]> =>
    (await pool.query(sql, values)).rows

  const firstRow = async (sql: string, values: unknown[]) => (await query(sql, values))[0]

  const encrypted = decodeId(
    await firstRow(
      `SELECT j.id FROM "${cfg.schema}".jobs j JOIN "${cfg.schema}".associations a ON a.job_id=j.id
       WHERE a.sandbox_id=$1 AND a.generation=$2 AND j.operation='playground.synthetic-showcase'
       AND j.slot='encrypted-document' AND j.kind='playground.synthetic-document-export' AND j.state='Completed'`,
      [sandbox.ref.sandboxId, sandbox.ref.generation]
    )
  )

  const repair = decodeRepair(
    await firstRow(
      `SELECT r.receipt FROM "${cfg.schema}".repair_receipts r WHERE r.sandbox_id=$1 AND r.request_id='synthetic-corrected-showcase-v1'`,
      [sandbox.ref.sandboxId]
    )
  )

  assert.equal(repair.receipt.result._tag, "Committed")
  const root = repair.receipt.result.sourceJobId

  const storedPayload = async () =>
    decodePayload(
      await firstRow(`SELECT payload FROM "${cfg.schema}".job_payloads WHERE job_id=$1`, [encrypted.id])
    ).payload

  report.checks.push("stored encrypted fixture and actual successful trusted repair receipt")
  report.stage = "actual workerd PG admission"
  local = await createLocal(cfg, { https: false, localPrivate: true })

  if (!missingOnly && !remainingOnly) {
    for (const host of ["127.0.0.1", "localhost"]) {
      const origin: string = local.origin.replace("127.0.0.1", host)
      const base = `sandboxId=${sandbox.ref.sandboxId}&generation=${sandbox.ref.generation}`

      const response: Response = await local.mf.dispatchFetch(
        `${origin}/api/demo/jobs/detail?${base}&jobId=${encrypted.id}`
      )

      assert.equal(response.status, 200)
      const detail = Schema.decodeUnknownSync(Jobs.JobDetail)(await response.json())
      assert.equal(detail.payload._tag, "Available")
      assert.equal(detail.payload.encryption, "SyntheticDocumentV1")
      assert.equal(detail.job.state, "Completed")
      assert.doesNotMatch(JSON.stringify(detail.payload.encoded), /demo-|synthetic|playground|duplicate invoice/i)

      assert.deepEqual(detail.payload.encoded, JSON.parse((await storedPayload()).toString("utf8")))

      assert.equal(
        (
          await local.mf.dispatchFetch(`${origin}/api/demo/jobs/repair`, {
            method: "POST",
            headers: { "X-Local-Private": "true" },
            body: "{}"
          })
        ).status,
        404
      )
    }

    report.checks.push("actual stored payload byte identity on both aliases; public mutation refusal")
  }

  report.stage = "production browser stored decrypt and navigation"
  const chromiumBrowser = await chromium.launch({ headless: true })
  browser = chromiumBrowser
  const context = await browser.newContext()
  const page = await context.newPage()
  const requests: Array<{ url: string; method: string }> = []
  page.on("request", (request) => requests.push({ url: request.url(), method: request.method() }))
  const errors: string[] = []
  page.on("pageerror", () => errors.push("pageerror"))

  if (!missingOnly && !remainingOnly) {
    for (const host of ["127.0.0.1", "localhost"]) {
      const origin = local.origin.replace("127.0.0.1", host)
      await page.goto(`${origin}/demo/jobs/${encrypted.id}?generation=${sandbox.ref.generation}`)
      await page.getByLabel("Demo unlock code").waitFor({ timeout: 15000 })
      await page.getByLabel("Demo unlock code").fill("wrong")
      await page.getByRole("button", { name: "Unlock locally" }).click()
      assert.equal(await page.getByLabel("Readable payload").count(), 0)
      await page.getByLabel("Demo unlock code").fill("123")
      await page.getByRole("button", { name: "Unlock locally" }).click()
      await page.getByLabel("Readable payload").waitFor()
      await expect(page.getByLabel("Readable payload")).toContainText("Issue a duplicate invoice")
      await page.getByRole("button", { name: "Relock" }).click()
      assert.equal(await page.getByLabel("Readable payload").count(), 0)
      assert.deepEqual(await page.evaluate(() => [localStorage.length, sessionStorage.length]), [0, 0])
    }

    assert.deepEqual(errors, [])
    assert.ok(requests.every((request) => request.method === "GET"))

    assert.ok(
      requests.every(
        (request) =>
          !request.url.includes("duplicate%20invoice") && !request.url.includes(cfg.encryptionKey)
      )
    )

    report.checks.push(
      "production Client with real stored decrypt/wrong code/relock/no storage or key transmission, both aliases"
    )
  }

  report.runtime = { chromium: browser.version() }
  const origin = local.origin

  const scenario = async (name: string, run: () => Promise<void>) => {
    if (selectedGroups) {
      const groups = selectedGroups.filter((group) => name.includes(group))

      if (!groups.length) {
        return
      }

      for (const group of groups) {
        matched.add(group)
      }
    }

    report.stage = name

    try {
      await run()
      report.checks.push(name)
    } catch (error) {
      report.failures.push({
        stage: name,
        failureClass: error instanceof Error ? error.name : "Unknown",
        site: error instanceof Error ? error.stack?.match(/RepairCombined\.ts:\d+:\d+/)?.[0] : undefined
      })
    }
  }

  if (!missingOnly && !selectedGroups) {
    if (remainingOnly) {
      await page.goto(`${origin}/demo`)
      await expect(page.getByRole("table", { name: "Background jobs" })).toBeVisible()
    }

    try {
      report.stage = "stored demo navigation, filter and return focus"

      if (!remainingOnly) {
        await page.getByRole("button", { name: "Back to jobs", exact: true }).click()
      }

      await expect(page.getByRole("table", { name: "Background jobs" })).toBeVisible()
      report.stage = "stored list first selection"
      const first = page.locator(".job-list tr button").first()
      const selectedId = await first.innerText()
      await first.click()
      await expect(page.getByRole("dialog")).toBeVisible()
      report.stage = "stored drawer Escape and focus"
      await page.keyboard.press("Escape")
      await expect(page.getByRole("dialog")).toHaveCount(0)
      await expect(page.getByRole("button", { name: selectedId, exact: true })).toBeFocused()
      await page.getByRole("button", { name: selectedId, exact: true }).click()
      report.stage = "stored drawer full details"
      await page.getByRole("button", { name: "Open full details", exact: true }).click()
      await expect(page.getByRole("heading", { name: "Job details", exact: true })).toBeVisible()
      await page.getByRole("button", { name: "Back to jobs", exact: true }).click()
      await expect(page.getByRole("button", { name: selectedId, exact: true })).toBeFocused()
      await page.setViewportSize({ width: 390, height: 844 })
      await page.getByRole("button", { name: selectedId, exact: true }).click()
      await page.getByRole("button", { name: "Close job details", exact: true }).click()
      await expect(page.getByRole("dialog")).toHaveCount(0)
      await page.setViewportSize({ width: 1280, height: 900 })
      report.checks.push("stored demo drawer/Escape/focus/full/Back/mobile close")
    } catch (error) {
      report.failures.push({
        stage: report.stage,
        failureClass: error instanceof Error ? error.name : "Unknown",
        expected: "selected job button receives focus after Escape/Back",
        activeElement: await page.evaluate(() => ({
          tag: document.activeElement?.tagName,
          jobId: document.activeElement?.getAttribute("data-job-id"),
          fallback: document.activeElement?.hasAttribute("data-jobs-focus-fallback")
        }))
      })
    }

    if (!remainingOnly) {
      report.stage = "stored ciphertext tamper, relock and generation fencing"

      const original = await storedPayload()
      // Check in place: rebuilding a Struct in schema order changes the
      // canonical payload bytes before the decrypt check ever runs.
      const parsed: unknown = JSON.parse(original.toString("utf8"))
      assert(isDocument(parsed))
      assert(original.equals(Buffer.from(JSON.stringify(parsed))))
      const [first, ...rest] = parsed.document.ciphertext
      assert(first !== undefined)
      const tampered = { ...parsed, document: { ...parsed.document, ciphertext: [first ^ 1, ...rest] } }
      assert(isDocument(tampered))

      try {
        await query(`UPDATE "${cfg.schema}".job_payloads SET payload=$2 WHERE job_id=$1`, [
          encrypted.id,
          Buffer.from(JSON.stringify(tampered))
        ])

        await page.goto(`${origin}/demo/jobs/${encrypted.id}?generation=${sandbox.ref.generation}`)
        await page.getByLabel("Demo unlock code").fill("123")
        await page.getByRole("button", { name: "Unlock locally", exact: true }).click()

        await expect(
          page.getByText("Locked · authentication failed. Demo code: 123.", {
            exact: true
          })
        ).toBeVisible()

        await expect(page.getByLabel("Readable payload")).toHaveCount(0)
      } finally {
        await query(`UPDATE "${cfg.schema}".job_payloads SET payload=$2 WHERE job_id=$1`, [
          encrypted.id,
          original
        ])
      }

      await page.reload()
      await page.getByLabel("Demo unlock code").fill("123")
      await page.getByRole("button", { name: "Unlock locally", exact: true }).click()
      await expect(page.getByLabel("Readable payload")).toBeVisible()
      await page.getByRole("button", { name: "Back to jobs", exact: true }).click()
      await expect(page.getByLabel("Readable payload")).toHaveCount(0)
      await page.goto(`${origin}/demo/jobs/${encrypted.id}?generation=${sandbox.ref.generation + 1}`)
      await expect(page.getByLabel("Demo unlock code")).toHaveCount(0)

      report.checks.push(
        "actual stored ciphertext tamper rejects; original bytes restored; navigation relock and stale generation"
      )
    }
  } else if (missingOnly) {
    report.inheritedFailure = {
      receipt: "browser-final-attempt/combined-receipt.json",
      stage: "stored drawer Escape and focus"
    }
  }

  if (remainingOnly) {
    const listResponse = (path: string, key: string, value: string) =>
      page.waitForResponse((response) => {
        const url = new URL(response.url())

        return url.pathname === path && url.searchParams.get(key) === value && response.status() === 200
      })

    await scenario("actual stored page/cursor/scroll/full/browser Back preservation", async () => {
      await page.goto(`${origin}/demo`)
      await expect(page.getByRole("table", { name: "Background jobs" })).toBeVisible()
      await page.getByLabel("Rows per page").selectOption("20")

      const nextResponse = page.waitForResponse((response) => {
        const url = new URL(response.url())

        return (
          url.pathname === "/api/demo/jobs" && url.searchParams.has("cursor") && response.status() === 200
        )
      })

      await page.getByRole("button", { name: "Next page", exact: true }).click()
      const response = await nextResponse
      const cursor = new URL(response.url()).searchParams.get("cursor")
      assert.ok(cursor)

      await expect(page.getByRole("button", { name: "Page 2", exact: true })).toHaveAttribute(
        "aria-current",
        "page"
      )

      const id = await page.locator("button[data-job-id]").first().innerText()
      await page.getByRole("button", { name: id, exact: true }).click()
      await expect(page.getByRole("dialog")).toBeVisible()
      await page.evaluate(() => window.scrollTo(0, 300))
      const scrollY = await page.evaluate(() => window.scrollY)
      assert.ok(scrollY > 0)
      await page.getByRole("button", { name: "Open full details", exact: true }).click()
      await expect(page.getByRole("heading", { name: "Job details", exact: true })).toBeVisible()

      const returnedResponse = page.waitForResponse((response) => {
        const url = new URL(response.url())

        return (
          url.pathname === "/api/demo/jobs" &&
          url.searchParams.get("cursor") === cursor &&
          response.status() === 200
        )
      })

      await page.goBack()
      await returnedResponse

      await expect(page.getByRole("button", { name: "Page 2", exact: true })).toHaveAttribute(
        "aria-current",
        "page"
      )

      await expect(page.getByLabel("Rows per page")).toHaveValue("20")
      await expect(page.getByRole("button", { name: id, exact: true })).toBeFocused()
      await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(scrollY)
      assert.equal(new URL(page.url()).searchParams.get("view"), "jobs")
    })

    await scenario("actual stored problem view/filter/full/related/Back preservation", async () => {
      await page.goto(`${origin}/demo`)
      const resolved = listResponse("/api/demo/jobs/problems", "resolution", "Resolved")
      await page.getByLabel("Resolution", { exact: true }).selectOption("Resolved")
      const response = await resolved
      // Kind is an API-only filter. Reuse the real browser query and prove
      // that the selected row belongs to the stored showcase repair.
      const exact = new URL(response.url())
      exact.searchParams.set("name", "playground.welcome-email")
      const filtered = await context.request.get(exact.href)
      assert.equal(filtered.status(), 200)
      const { items } = decodeProblems(await filtered.json())
      const item = items.find((row) => row.problem.rootJobId === root)
      assert(item?.representative)
      assert.equal(item.problem.state, "Resolved")
      assert.equal(item.representative.catalog.name, "playground.welcome-email")
      const id = item.representative.jobId
      const row = page.getByRole("row").filter({ has: page.getByRole("button", { name: id, exact: true }) })
      await expect(row.locator("strong")).toHaveAttribute("title", "playground.welcome-email v1")
      await page.getByRole("button", { name: id, exact: true }).click()
      await page.getByRole("button", { name: "Open full details", exact: true }).click()
      await expect(page.getByRole("heading", { name: "Job details", exact: true })).toBeVisible()
      const related = page.getByRole("button", { name: /^Open related job / }).first()
      const relatedId = (await related.getAttribute("aria-label"))?.slice("Open related job ".length)
      assert(relatedId)
      await related.click()
      await expect.poll(() => new URL(page.url()).pathname).toBe(`/demo/jobs/${relatedId}`)
      await expect(page.getByRole("heading", { name: "Job details", exact: true })).toBeVisible()
      await page.getByRole("button", { name: "Back to jobs", exact: true }).click()
      await expect(page.getByLabel("Resolution", { exact: true })).toHaveValue("Resolved")
      await expect(row.locator("strong")).toHaveAttribute("title", "playground.welcome-email v1")
      assert.equal(new URL(page.url()).searchParams.get("resolution"), "Resolved")
      assert.equal(new URL(page.url()).searchParams.get("view"), "problems")
      await expect(page.getByRole("button", { name: id, exact: true })).toBeFocused()
    })

    await scenario("actual stored direct link/mobile/full/Back safe fallback", async () => {
      const mobile = await chromiumBrowser.newContext({ viewport: { width: 390, height: 844 } })

      try {
        const tab = await mobile.newPage()
        await tab.goto(`${origin}/demo/jobs/${encrypted.id}?generation=${sandbox.ref.generation}`)
        await expect(tab.getByLabel("Demo unlock code")).toBeVisible()
        await tab.getByRole("button", { name: "Back to jobs", exact: true }).click()
        await expect(tab.getByRole("table", { name: "Background jobs" })).toBeVisible()
        await expect(tab.locator("[data-jobs-focus-fallback]")).toBeFocused()
        const id = await tab.locator("button[data-job-id]").first().innerText()
        await tab.getByRole("button", { name: id, exact: true }).click()
        await expect(tab.getByRole("dialog")).toBeVisible()
        await tab.getByRole("button", { name: "Open full details", exact: true }).click()
        await expect(tab.getByRole("heading", { name: "Job details", exact: true })).toBeVisible()
        await tab.getByRole("button", { name: "Back to jobs", exact: true }).click()
        await expect(tab.getByRole("button", { name: id, exact: true })).toBeFocused()
      } finally {
        await mobile.close()
      }
    })

    await scenario("actual stored live read retains dialog and restores exact identity", async () => {
      await page.goto(`${origin}/demo`)
      const id = await page.locator("button[data-job-id]").first().innerText()
      await page.getByRole("button", { name: id, exact: true }).click()
      await expect(page.getByRole("dialog")).toBeVisible()
      const dialog = await page.getByRole("dialog").elementHandle()
      assert(dialog)

      const refreshed = page.waitForResponse(
        (response) => new URL(response.url()).pathname === "/api/demo/jobs" && response.status() === 200
      )

      await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")))
      await refreshed
      await expect(page.getByRole("dialog")).toBeVisible()
      assert.equal(await dialog.evaluate((node) => node.isConnected), true)
      await page.keyboard.press("Escape")
      await expect(page.getByRole("dialog")).toHaveCount(0)
      await expect(page.getByRole("button", { name: id, exact: true })).toBeFocused()
    })

    await scenario("actual stored state-filter full/Back preservation", async () => {
      await page.goto(`${origin}/demo`)
      const completed = listResponse("/api/demo/jobs", "state", "Completed")
      await page.getByRole("tab", { name: /^Completed/ }).click()
      const { items } = decodeJobs(await (await completed).json())
      assert(items[0])
      await expect(page.getByRole("tab", { name: /^Completed/ })).toHaveAttribute("aria-selected", "true")
      const id = items[0].jobId
      assert.equal(items[0].state, "Completed")
      await page.getByRole("button", { name: id, exact: true }).click()
      await page.getByRole("button", { name: "Open full details", exact: true }).click()
      await expect(page.getByRole("heading", { name: "Job details", exact: true })).toBeVisible()
      await page.getByRole("button", { name: "Back to jobs", exact: true }).click()
      await expect(page.getByRole("tab", { name: /^Completed/ })).toHaveAttribute("aria-selected", "true")
      await expect(page.getByRole("button", { name: id, exact: true })).toBeFocused()
    })

    await scenario(
      "actual stored in-flight real decrypt/navigation/new identity fences completion",
      async () => {
        await page.goto(`${origin}/demo/jobs/${encrypted.id}?generation=${sandbox.ref.generation}`)
        await expect(page.getByLabel("Demo unlock code")).toBeVisible()

        // Hold the real Web Crypto completion, never substitute ciphertext or HTTP.
        await page.evaluate(() => {
          const original = crypto.subtle.decrypt.bind(crypto.subtle)
          let release!: () => void

          const gate = new Promise<void>((done) => {
            release = done
          })

          window.__repairDecrypt = { entered: false, finished: false, release, original }

          crypto.subtle.decrypt = async (...args) => {
            window.__repairDecrypt.entered = true
            const result = await original(...args)
            await gate
            window.__repairDecrypt.finished = true

            return result
          }
        })

        await page.getByLabel("Demo unlock code").fill("123")
        await page.getByRole("button", { name: "Unlock locally", exact: true }).click()
        await expect.poll(() => page.evaluate(() => window.__repairDecrypt.entered)).toBe(true)
        await page.getByRole("button", { name: "Back to jobs", exact: true }).click()
        await expect(page.getByRole("table", { name: "Background jobs" })).toBeVisible()

        const id = await page
          .locator(`button[data-job-id]:not([data-job-id="${encrypted.id}"])`)
          .first()
          .innerText()

        assert.notEqual(id, encrypted.id)
        await page.getByRole("button", { name: id, exact: true }).click()
        await expect(page.getByRole("dialog")).toBeVisible()
        await page.evaluate(() => window.__repairDecrypt.release())
        await expect.poll(() => page.evaluate(() => window.__repairDecrypt.finished)).toBe(true)
        await expect(page.getByLabel("Readable payload")).toHaveCount(0)
        await page.keyboard.press("Escape")
        // Reopen original identity without full document reload; old completion stays revoked.
        await expect(page.getByRole("dialog")).toHaveCount(0)
        const completed = listResponse("/api/demo/jobs", "state", "Completed")
        await page.getByRole("tab", { name: /^Completed/ }).click()
        let jobs = decodeJobs(await (await completed).json())
        const limit = Number(await page.getByLabel("Rows per page").inputValue())
        assert(limit > 0)
        const pages = Math.ceil(jobs.filteredTotal / limit)

        for (let index = 1; !jobs.items.some((job) => job.jobId === encrypted.id); index++) {
          assert(index < pages && jobs.nextCursor, "Stored encrypted job missing from completed pages")
          const next = listResponse("/api/demo/jobs", "cursor", jobs.nextCursor)
          await page.getByRole("button", { name: "Next page", exact: true }).click()
          jobs = decodeJobs(await (await next).json())
        }

        await page.getByRole("button", { name: encrypted.id, exact: true }).click()
        await expect(page.getByLabel("Demo unlock code")).toHaveValue("")
        await expect(page.getByLabel("Readable payload")).toHaveCount(0)

        await page.evaluate(() => {
          crypto.subtle.decrypt = window.__repairDecrypt.original
          Reflect.deleteProperty(window, "__repairDecrypt")
        })

        assert.deepEqual(await page.evaluate(() => [localStorage.length, sessionStorage.length]), [0, 0])
      }
    )

    await scenario("actual stored browser expiry removes unlocked content and prevents remount", async () => {
      const expiredContext = await chromiumBrowser.newContext()

      try {
        const tab = await expiredContext.newPage()
        await tab.clock.install({ time: new Date() })
        await tab.goto(`${origin}/demo/jobs/${encrypted.id}?generation=${sandbox.ref.generation}`)
        await tab.getByLabel("Demo unlock code").fill("123")
        await tab.getByRole("button", { name: "Unlock locally", exact: true }).click()
        await expect(tab.getByLabel("Readable payload")).toBeVisible()
        // Advance only browser time beyond the actual stored admission expiry.
        // DB time, authority, history and production bundle remain unchanged.
        const advance = sandbox.expiresAt - (await tab.evaluate(() => Date.now())) + 2000
        assert.ok(advance > 0)
        await tab.clock.fastForward(advance)
        await expect(tab.getByLabel("Readable payload")).toHaveCount(0)
        await expect(tab.getByLabel("Demo unlock code")).toHaveCount(0)
        await tab.getByRole("button", { name: "Back to jobs", exact: true }).click()
        await expect(tab.getByLabel("Readable payload")).toHaveCount(0)
        assert.deepEqual(await tab.evaluate(() => [localStorage.length, sessionStorage.length]), [0, 0])

        report.expiryMethod =
          "bounded browser-clock advance past actual PG sandbox.expiresAt; natural DB-time expiry not retested"
      } finally {
        await expiredContext.close()
      }
    })

    assert.deepEqual(matched, new Set(selectedGroups), "Unknown repair browser group")
    assert.deepEqual(errors, [])
    assert.ok(requests.every((request) => request.method === "GET"))
    assert.ok(requests.every((request) => !request.url.includes(cfg.encryptionKey)))
    report.checks.push("remaining browser groups: no page errors, mutations or private key transmission")
  }

  await context.close()

  if (!remainingOnly) {
    report.stage = "trusted private browser correction and actual reconciliation"
    const privateContext = await browser.newContext()
    const privatePage = await privateContext.newPage()
    await privatePage.goto(`${origin}/jobs`)
    // A fresh private session seeds its own jobs before the first list read.
    await expect(privatePage.getByRole("table", { name: "Background jobs" })).toBeVisible({ timeout: 15000 })
    const cookies = await privateContext.cookies()
    const token = cookies.find((cookie) => cookie.name === Cookies.names(origin, true).csrf)?.value
    assert(token)

    const post = async (path: string, body?: ScenarioCommand): Promise<unknown> => {
      const response = await privateContext.request.post(origin + path, {
        headers: {
          Origin: origin,
          "X-Playground-CSRF": token,
          "Content-Type": "application/json"
        },
        ...(body ? { data: body } : {})
      })

      assert.equal(response.status(), 200)

      return response.json()
    }

    const described = Schema.decodeUnknownSync(SandboxView)(await post("/api/sandbox"))
    const ref = described.ref

    const produce = async (scenario: ScenarioId) => {
      const result = Schema.decodeUnknownSync(ScenarioResult)(
        await post("/api/scenarios", {
          sandbox: ref,
          requestId: crypto.randomUUID(),
          scenario,
          count: 6
        })
      )

      assert.equal(result._tag, "Committed")
      assert.equal(result.jobIds.length, 6)

      return result.jobIds
    }

    const failed = await produce("terminal-failure")
    await runtime.drainRecorded()
    await runtime.drainRecorded()

    const known = decodeId(
      await firstRow(
        `SELECT j.id FROM "${cfg.schema}".jobs j JOIN "${cfg.schema}".associations a ON a.job_id=j.id WHERE a.sandbox_id=$1 AND a.generation=$2 AND j.kind='playground.welcome-email' AND j.state='Dead' AND j.id=ANY($3) ORDER BY j.id LIMIT 1`,
        [ref.sandboxId, ref.generation, failed]
      )
    )

    await privatePage.goto(`${origin}/jobs/${known.id}?generation=${ref.generation}`)
    await privatePage.getByRole("button", { name: "Correct and redrive", exact: true }).click()

    await privatePage
      .getByLabel("Operator note")
      .fill("Recorded browser qualification correction")

    await privatePage.getByLabel("Investigation", { exact: true }).selectOption("KnownFailure")
    await privatePage.getByLabel("I confirm possible duplicate effects").check()
    await privatePage.getByRole("button", { name: "JSON", exact: true }).click()
    const editor = privatePage.getByLabel("Replacement JSON")
    const payload = Schema.decodeSync(Schema.fromJsonString(Schema.JsonObject))(await editor.inputValue())
    await editor.fill("{}")
    await expect(privatePage.getByRole("button", { name: "Submit repair", exact: true })).toBeDisabled()
    await editor.fill(JSON.stringify(payload))
    await privatePage.getByRole("button", { name: "Fields", exact: true }).click()
    await expect(privatePage.getByRole("button", { name: "Submit repair", exact: true })).toBeDisabled()
    await privatePage.getByLabel("Provider behavior", { exact: true }).selectOption("success")
    await expect(privatePage.getByText("Changed: /behavior", { exact: true })).toBeVisible()
    await privatePage.getByRole("button", { name: "Submit repair", exact: true }).click()
    await expect(privatePage.getByRole("dialog")).toHaveCount(0)
    await runtime.drainRecorded()
    await runtime.drainRecorded()
    await privatePage.reload()

    await expect(privatePage.getByLabel("Job overview")).toContainText("Resolved", { timeout: 15000 })

    const problemFor = async (id: JobId) =>
      decodeProblem(
        await firstRow(
          `SELECT j.state,p.problem FROM "${cfg.schema}".jobs j JOIN "${cfg.schema}".job_problems p ON p.root_job_id=j.id WHERE j.id=$1`,
          [id]
        )
      )

    const resolved = await problemFor(known.id)

    assert.equal(resolved.state, "Dead")
    assert.equal(resolved.problem.state, "Resolved")

    const successor = Schema.decodeUnknownSync(Schema.Struct({ state: JobState }))(
      await firstRow(`SELECT state FROM "${cfg.schema}".jobs WHERE id=$1`, [
        resolved.problem.activeSuccessorJobId
      ])
    )

    assert.equal(successor.state, "Completed")

    report.checks.push(
      "private actual browser invalid schema/diff/corrected repair -> actual worker Completed and separate Resolved; source remains Dead"
    )

    report.stage = "actual unknown problem browser manual close"

    const isolated = await produce("isolated")
    await runtime.drainRecorded()

    const unknown = decodeId(
      await firstRow(
        `SELECT j.id FROM "${cfg.schema}".jobs j JOIN "${cfg.schema}".associations a ON a.job_id=j.id WHERE a.sandbox_id=$1 AND a.generation=$2 AND j.state='Isolated' AND j.id=ANY($3) ORDER BY j.id LIMIT 1`,
        [ref.sandboxId, ref.generation, isolated]
      )
    )

    await privatePage.goto(`${origin}/jobs/${unknown.id}?generation=${ref.generation}`)
    await privatePage.getByRole("button", { name: "Close problem", exact: true }).click()

    await privatePage
      .getByLabel("Operator note")
      .fill("Explicit synthetic investigation closure")

    await expect(privatePage.getByRole("button", { name: "Record resolution", exact: true })).toBeDisabled()
    await privatePage.getByLabel("I acknowledge unresolved external effects").check()
    await privatePage.getByRole("button", { name: "Record resolution", exact: true }).click()
    await expect(privatePage.getByRole("dialog")).toHaveCount(0)
    await privatePage.reload()
    await expect(privatePage.getByLabel("Job overview")).toContainText("Resolved")

    const manual = await problemFor(unknown.id)

    assert.equal(manual.state, "Isolated")
    assert.equal(manual.problem.outcomeKnowledge, "Unknown")
    assert.equal(manual.problem.resolution?.kind, "ManualClose")

    report.checks.push(
      "actual browser unknown manual close requires acknowledgement and preserves execution/knowledge"
    )

    report.stage = "isolated correction after investigation"

    const isolatedSource = decodeId(
      await firstRow(
        `SELECT id FROM "${cfg.schema}".jobs WHERE id=ANY($1) AND id<>$2 AND state='Isolated' AND kind IN ('playground.welcome-email','playground.image-processing','playground.webhook-delivery') ORDER BY id LIMIT 1`,
        [isolated, unknown.id]
      )
    )

    await privatePage.goto(`${origin}/jobs/${isolatedSource.id}?generation=${ref.generation}`)
    await privatePage.getByRole("button", { name: "Correct and redrive", exact: true }).click()
    await privatePage.getByLabel("Provider behavior", { exact: true }).selectOption("success")
    await privatePage.getByLabel("Operator note").fill("Correct isolated fixture")
    const investigation = privatePage.getByLabel("Investigation", { exact: true })
    await expect(investigation.locator('option[value="KnownFailure"]')).toHaveCount(0)
    await investigation.selectOption("ConfirmedNotApplied")
    await privatePage.getByLabel("I confirm possible duplicate effects").check()
    const submit = privatePage.getByRole("button", { name: "Submit repair", exact: true })
    await expect(submit).toBeDisabled()
    await privatePage.getByLabel("Investigation reason").fill("Confirmed no synthetic delivery")
    const committed = privatePage.waitForResponse("**/api/jobs/repair")
    await submit.click()
    assert.equal((await committed).status(), 200)
    await runtime.drainRecorded()
    await runtime.drainRecorded()
    await privatePage.reload()
    await expect(privatePage.getByLabel("Job overview")).toContainText("Resolved", { timeout: 15000 })
    const repaired = await problemFor(isolatedSource.id)
    assert.equal(repaired.state, "Isolated")
    assert.equal(repaired.problem.state, "Resolved")
    assert.equal(repaired.problem.resolution?.kind, "SuccessorCompleted")
    assert(repaired.problem.activeSuccessorJobId)

    await privatePage
      .getByRole("button", { name: `Open related job ${repaired.problem.activeSuccessorJobId}` })
      .click()

    await expect(privatePage.getByLabel("Job overview")).toContainText("Completed")
    await expect(privatePage.getByLabel("Job overview")).toContainText(isolatedSource.id)
    report.checks.push("investigated Isolated correction retains source and links the completed successor")

    report.stage = "actual scoped execution and problem counts/pagination"

    const get = async (path: string): Promise<unknown> => {
      const response = await privateContext.request.get(origin + path)
      assert.equal(response.status(), 200)

      return response.json()
    }

    const base = `sandboxId=${ref.sandboxId}&generation=${ref.generation}`

    // The local worker keeps producing and completing jobs. Compare reads from
    // one stable interval, identified by every execution's lifecycle version.
    const executions = () =>
      query(
        `SELECT j.id,j.state,j.lifecycle_version FROM "${cfg.schema}".jobs j JOIN "${cfg.schema}".associations a ON a.job_id=j.id WHERE a.sandbox_id=$1 AND a.generation=$2 ORDER BY j.id`,
        [ref.sandboxId, ref.generation]
      ).then(decodeExecutions)

    const observe = async () => {
      for (let attempt = 0; attempt < 5; attempt++) {
        const before = await executions()
        const jobs = decodeJobs(await get(`/api/jobs?${base}&limit=1`))
        const problems = decodeProblems(await get(`/api/jobs/problems?${base}&limit=1`))
        const filtered = decodeProblems(await get(`/api/jobs/problems?${base}&limit=1&resolution=Resolved`))
        const after = await executions()

        if (isDeepStrictEqual(before, after)) {
          return { jobs, problems, filtered, rows: after }
        }
      }

      throw new Error("No stable execution snapshot for scoped statistics")
    }

    const { jobs, problems, filtered, rows } = await observe()
    const counts = new Map<typeof JobState.Type, number>()

    for (const row of rows) {
      counts.set(row.state, (counts.get(row.state) ?? 0) + 1)
    }

    for (const [state, n] of counts) {
      assert.equal(jobs.stats[state], n)
    }

    assert.equal(jobs.stats.total, rows.length)
    assert.deepEqual(problems.stats, jobs.stats)

    assert.equal(
      problems.attentionStats.needsAttention,
      problems.attentionStats.Open + problems.attentionStats.InProgress
    )

    assert.ok(problems.nextCursor)

    const next = decodeProblems(
      await get(`/api/jobs/problems?${base}&limit=1&cursor=${encodeURIComponent(problems.nextCursor)}`)
    )

    assert(next.items[0] && problems.items[0] && filtered.items[0])
    assert.notEqual(next.items[0].problem.rootJobId, problems.items[0].problem.rootJobId)
    assert.equal(filtered.items[0].problem.state, "Resolved")
    assert.deepEqual(filtered.stats, jobs.stats)

    report.checks.push(
      "real PG global execution stats remain independent of resolution; one chain/problem; filtered signed problem pagination"
    )

    report.stage = "public config server-side private admission rejection"
    publicLocal = await createLocal(cfg, { https: false, localPrivate: false })

    for (const host of ["127.0.0.1", "localhost"]) {
      const publicOrigin = publicLocal.origin.replace("127.0.0.1", host)

      for (const path of [
        "/jobs",
        `/jobs/${known.id}`,
        "/api/sandbox/issue",
        "/api/jobs/repair",
        "/api/jobs/resolution",
        "/api/demo/jobs/repair",
        "/api/demo/jobs/resolution"
      ]) {
        const response: Response = await publicLocal.mf.dispatchFetch(publicOrigin + path, {
          method: path.startsWith("/api") ? "POST" : "GET",
          headers: {
            Origin: publicOrigin,
            "X-Local-Private": "true",
            Cookie: cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join("; ")
          },
          ...(path.startsWith("/api") ? { body: "{}" } : {})
        })

        assert.equal(response.status, 404)
      }
    }

    report.checks.push(
      "both aliases false-config private pages/mutations and public demo mutations reject spoofed private flag/cookies"
    )

    await privateContext.close()
  }

  report.currentSliceSuccess = report.failures.length === 0
  report.success = report.currentSliceSuccess && !report.inheritedFailure

  if (!report.success) {
    process.exitCode = 1
  }
} catch (error) {
  report.failureClass = error instanceof Error ? error.name : "Unknown"

  report.failureSite =
    error instanceof Error
      ? error.stack
          ?.split("\n")
          .filter((line) => /RepairCombined\.ts:\d+/.test(line))
          .map((line) => line.match(/RepairCombined\.ts:\d+:\d+/)?.[0])
      : undefined

  report.sqlFailure = safeFailure?.(error)
  process.exitCode = 1
} finally {
  if (browser) {
    await browser.close()
  }

  if (publicLocal) {
    await publicLocal.mf.dispose()
  }

  if (local) {
    await local.mf.dispose()
  }

  await pool.end()
  report.servicesClosed = true
  writeFileSync(`${directory}/combined-receipt.json`, JSON.stringify(report, null, 2) + "\n")
  console.log(JSON.stringify(report))
}
