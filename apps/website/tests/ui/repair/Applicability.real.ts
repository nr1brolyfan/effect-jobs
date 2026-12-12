import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { resolve } from "node:path"
import { performance } from "node:perf_hooks"
import { Pool } from "pg"
import { Schema } from "effect"
import type { JobState } from "effect-jobs/JobLifecycle"
import { SandboxView, limits } from "@effect-jobs/playground-contracts/Sandbox"
import { JobDetail } from "@effect-jobs/playground-contracts/Jobs"
import {
  ScenarioResult,
  type ScenarioId
} from "@effect-jobs/playground-contracts/Scenarios"
import {
  JobOperatorCommand,
  JobOperatorResult,
  matchesCommandResult
} from "@effect-jobs/playground-contracts/Operators"
import {
  JobRepairCommand,
  JobRepairResult,
  JobProblem
} from "@effect-jobs/playground-contracts/Repairs"
// Bounded real PostgreSQL/native host/browser qualification. No lifecycle SQL writes.
const { createLocal, readQualificationConfiguration } = (await import(
  new URL("../../../../playground-worker/tests/integration/Local.ts", import.meta.url)
    .href
)) as typeof import("../../../../playground-worker/tests/integration/Local.js")
const require = createRequire(resolve("apps/playground-worker/package.json"))
const { chromium, expect } =
  require("@playwright/test") as typeof import("@playwright/test")
const output = ".toolchain/task/real"
mkdirSync(output, { recursive: true })
const cfg = readQualificationConfiguration()
const { migrations } = (await import(
  process.env.PLAYGROUND_MIGRATIONS_MODULE ??
    resolve(".toolchain/integration/Migrations.mjs")
)) as typeof import("../../../../playground-worker/tests/integration/SchemaEntry.js")
const pool = new Pool({
  host: "127.0.0.1",
  port: cfg.port,
  user: cfg.user,
  password: cfg.password,
  database: cfg.database,
  connectionTimeoutMillis: 2000,
  statement_timeout: 5000
})
const checks: unknown[] = [],
  errors: string[] = []
const detailResponses: Array<{
  jobId: string | null
  generation: string | null
  status: number
}> = []
const sql = async <Row extends import("pg").QueryResultRow>(
  text: string,
  values: unknown[] = []
) => (await pool.query<Row>(text, values)).rows
interface JobRow {
  id: string
  state: typeof JobState.Type
  kind: string
  lifecycle_version: string
  attempts_made: string
  available_at: string
  source_job_id: string | null
  original_source_job_id: string | null
  redrive_kind: string | null
}
const strict = { onExcessProperty: "error" } as const
const reconciliationTimeout = 2 * limits.reconciliationMillis + 2000
const until = async (check: () => Promise<boolean>, label: string, ms = 30000) => {
  const deadline = performance.now() + ms
  while (!(await check())) {
    assert(performance.now() < deadline, label)
    await new Promise((done) => setTimeout(done, 200))
  }
}
let local: Awaited<ReturnType<typeof createLocal>> | undefined,
  browser: import("@playwright/test").Browser | undefined,
  page: import("@playwright/test").Page | undefined
let version: string | undefined
const failures: unknown[] = []
try {
  const [server] = await sql<{ server_version: string }>("SHOW server_version")
  assert(server)
  version = server.server_version
  assert.match(version, /^16\.15/)
  await sql(`CREATE SCHEMA "${cfg.schema}"`)
  for (const migration of migrations(cfg.schema)) {
    await sql(migration.sql)
  }
  cfg.connectionString = `postgres://${cfg.user}:${cfg.password}@127.0.0.1:${cfg.port}/${cfg.database}`
  local = await createLocal(cfg, { https: false, localPrivate: true })
  browser = await chromium.launch({
    headless: true,
    ...(process.env.UI_CHROMIUM_PATH
      ? { executablePath: process.env.UI_CHROMIUM_PATH }
      : {})
  })
  const context = await browser.newContext({
    permissions: ["clipboard-read", "clipboard-write"]
  })
  const activePage = await context.newPage()
  page = activePage
  activePage.setDefaultTimeout(8000)
  activePage.on("pageerror", (e) => errors.push(e.message))
  activePage.on("response", (response) => {
    const url = new URL(response.url())
    if (url.pathname === "/api/jobs/detail") {
      detailResponses.push({
        jobId: url.searchParams.get("jobId"),
        generation: url.searchParams.get("generation"),
        status: response.status()
      })
    }
  })
  await activePage.goto(local.origin + "/jobs")
  await expect(
    activePage.getByRole("heading", { name: "Background Jobs", exact: true })
  ).toBeVisible()
  const cookies = await context.cookies()
  const csrf = cookies.find((c) => c.name.startsWith("playground-local-csrf-"))?.value
  assert(csrf)
  const headers = {
    Origin: local.origin,
    "Content-Type": "application/json",
    "X-Playground-CSRF": csrf
  }
  const post = async (path: string, data?: unknown) => {
    const response = await context.request.post(local!.origin + path, {
      headers,
      data,
      timeout: 8000
    })
    assert.equal(response.status(), 200, path)
    return response.json()
  }
  const sandbox = Schema.decodeUnknownSync(
    SandboxView,
    strict
  )(await post("/api/sandbox"))
  const run = async (scenario: ScenarioId, count = 6) => {
    const requestId = crypto.randomUUID()
    const result = Schema.decodeUnknownSync(
      ScenarioResult,
      strict
    )(
      await post("/api/scenarios", {
        sandbox: sandbox.ref,
        requestId,
        scenario,
        count
      })
    )
    assert.equal(result._tag, "Committed")
    assert.deepEqual(result.sandbox, sandbox.ref)
    assert.equal(result.requestId, requestId)
    assert.equal(result.jobIds.length, count)
    assert.equal(new Set(result.jobIds).size, count)
    return result.jobIds
  }
  const pending = await run("delayed-success")
  const success = await run("success")
  const retry = await run("retry-then-success")
  const dead = await run("terminal-failure")
  const isolated = await run("isolated")
  const queryJobs = async (ids: readonly string[]) =>
    sql<JobRow>(
      `SELECT id,state,kind,lifecycle_version,attempts_made,available_at,source_job_id,original_source_job_id,redrive_kind
       FROM "${cfg.schema}".jobs WHERE id=ANY($1::text[])`,
      [ids]
    )
  const inspectJob = async (id: string) => {
    const [row] = await queryJobs([id])
    assert.equal(row?.id, id)
    assert(row)
    return row
  }
  const selectJob = async (
    ids: readonly string[],
    state: typeof JobState.Type,
    catalog?: string
  ) => {
    let rows: JobRow[] = []
    let selected: JobRow | undefined
    try {
      await until(async () => {
        rows = await queryJobs(ids)
        selected = rows.find(
          (row) => row.state === state && (catalog === undefined || row.kind === catalog)
        )
        return selected !== undefined
      }, `real ${state}`)
    } catch (error) {
      throw new Error(
        `Expected an admitted ${state} job${catalog ? ` in ${catalog}` : ""}; observed ${rows.map((row) => `${row.kind}:${row.state}`).join(", ")}`,
        { cause: error }
      )
    }
    assert(selected && ids.includes(selected.id))
    return selected.id
  }
  const pendingId = await selectJob(pending, "Pending")
  const chosen = {
    Pending: pendingId,
    Completed: await selectJob(success, "Completed"),
    RetryScheduled: await selectJob(retry, "RetryScheduled"),
    Dead: await selectJob(dead, "Dead", "playground.synthetic-document-export"),
    Isolated: await selectJob(isolated, "Isolated"),
    Cancelled: await selectJob(
      pending.filter((id) => id !== pendingId),
      "Pending"
    )
  }
  // A real UI cancellation supplies the Cancelled fixture and exercises live groups.
  const openFull = async (id: string) => {
    const fetched = activePage.waitForResponse(
      (response) => {
        const url = new URL(response.url())
        return (
          url.pathname === "/api/jobs/detail" &&
          url.searchParams.get("jobId") === id &&
          url.searchParams.get("sandboxId") === sandbox.ref.sandboxId &&
          url.searchParams.get("generation") === String(sandbox.ref.generation)
        )
      },
      { timeout: reconciliationTimeout }
    )
    await activePage
      .getByRole("button", { name: "Open full details", exact: true })
      .click()
    const response = await fetched
    assert.equal(response.status(), 200, "full detail read")
    const detail = Schema.decodeUnknownSync(JobDetail, strict)(await response.json())
    assert.equal(detail.job.jobId, id)
    assert.deepEqual(detail.sandbox, sandbox.ref)
    await expect(
      activePage.getByRole("heading", { name: "Job details", exact: true })
    ).toBeVisible({ timeout: reconciliationTimeout })
  }
  const open = async (id: string, expectedState: string, width: number) => {
    await activePage.setViewportSize({ width, height: 1000 })
    if (
      await activePage.getByRole("heading", { name: "Job details", exact: true }).count()
    ) {
      await activePage.getByRole("button", { name: "Back to jobs", exact: true }).click()
    } else if (
      await activePage
        .getByRole("button", { name: "Close job details", exact: true })
        .count()
    ) {
      await activePage
        .getByRole("button", { name: "Close job details", exact: true })
        .click()
    }
    const { state } = await inspectJob(id)
    assert.equal(state, expectedState)
    const tab = activePage.getByRole("tab", {
      name: new RegExp(`^${state === "RetryScheduled" ? "Retry scheduled" : state}\\b`)
    })
    if ((await tab.getAttribute("aria-selected")) !== "true") {
      await tab.click()
    }
    const size = activePage.getByRole("combobox", { name: "Rows per page" })
    if ((await size.inputValue()) !== "50") {
      await size.selectOption("50")
    }
    await activePage.getByRole("button", { name: id, exact: true }).click()
    await expect(
      activePage.getByRole("heading", { name: "Quick job details", exact: true })
    ).toBeVisible()
  }
  const operator = async (action: "cancel" | "retry-now", source: JobRow) => {
    const observed = activePage.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === "/api/jobs/operator" &&
        response.request().method() === "POST",
      { timeout: 8000 }
    )
    await activePage.getByRole("button", { name: "Confirm action", exact: true }).click()
    const response = await observed
    assert.equal(response.status(), 200)
    const command = Schema.decodeUnknownSync(
      JobOperatorCommand,
      strict
    )(response.request().postDataJSON())
    assert.deepEqual(command, {
      action,
      sandbox: sandbox.ref,
      requestId: command.requestId,
      jobId: source.id,
      expectedState: source.state,
      expectedLifecycleVersion: Number(source.lifecycle_version)
    })
    const receipt = Schema.decodeUnknownSync(
      JobOperatorResult,
      strict
    )(await response.json())
    assert(receipt._tag === "Committed" && matchesCommandResult(command, receipt))
    assert.equal(receipt.resultJobId, source.id)
    assert.equal(receipt.resultLifecycleVersion, command.expectedLifecycleVersion + 1)
    return receipt
  }
  await open(chosen.Cancelled, "Pending", 1280)
  const cancelling = await inspectJob(chosen.Cancelled)
  await activePage.getByRole("button", { name: "Cancel job", exact: true }).click()
  const cancelled = await operator("cancel", cancelling)
  assert.equal(cancelled.resultState, "Cancelled")
  assert.equal((await inspectJob(cancelled.resultJobId)).state, "Cancelled")
  await expect(activePage.getByRole("region", { name: "Job operators" })).toHaveCount(0, {
    timeout: reconciliationTimeout
  })
  await expect(
    activePage.getByRole("region", { name: "Repair and resolution", exact: true })
  ).toHaveCount(0)
  checks.push({
    action: "cancel",
    jobId: cancelled.resultJobId,
    version: cancelled.resultLifecycleVersion
  })
  for (const width of [1280, 390]) {
    for (const [state, id] of Object.entries(chosen)) {
      await open(id, state, width)
      for (const surface of ["drawer", "full"]) {
        if (surface === "full") {
          await openFull(id)
        }
        const payload = activePage.getByRole("region", {
          name: "Job payload",
          exact: true
        })
        await expect(payload.locator("dt")).toHaveCount(0)
        await expect(payload.getByRole("status")).toHaveCSS("position", "absolute")
        const expected =
          state === "Pending"
            ? ["Cancel job"]
            : state === "RetryScheduled"
              ? ["Retry now", "Cancel job"]
              : state === "Dead" || state === "Isolated"
                ? [
                    "Redrive as new job",
                    "Correct and redrive",
                    "Reconcile applied effect",
                    "Close problem"
                  ]
                : []
        for (const label of [
          "Retry now",
          "Cancel job",
          "Redrive as new job",
          "Correct and redrive",
          "Reconcile applied effect",
          "Close problem"
        ]) {
          await expect(
            activePage.getByRole("button", { name: label, exact: true })
          ).toHaveCount(expected.includes(label) ? 1 : 0)
        }
        if (state === "Dead") {
          await expect(
            activePage.getByRole("button", { name: "Correct and redrive", exact: true })
          ).toBeDisabled()
          await expect(
            activePage.getByText("Unlock the payload to correct and redrive.", {
              exact: true
            })
          ).toBeVisible()
        }
        await activePage.screenshot({
          path: `${output}/${state}-${surface}-${width}.png`,
          fullPage: surface === "full"
        })
        checks.push({ state, surface, width, expected })
      }
    }
  }
  await open(chosen.Dead, "Dead", 390)
  const source = await inspectJob(chosen.Dead)
  await activePage.getByLabel("Demo unlock code", { exact: true }).fill("wrong")
  await activePage.getByRole("button", { name: "Unlock locally", exact: true }).click()
  await expect(
    activePage.getByText("Locked · authentication failed. Demo code: 123.", {
      exact: true
    })
  ).toBeVisible()
  await activePage.screenshot({ path: `${output}/wrong-code.png`, fullPage: false })
  await activePage.getByLabel("Demo unlock code", { exact: true }).fill("123")
  await activePage.getByRole("button", { name: "Unlock locally", exact: true }).click()
  await expect(activePage.getByLabel("Readable payload", { exact: true })).toBeVisible()
  await expect(
    activePage.getByRole("button", { name: "Correct and redrive", exact: true })
  ).toBeEnabled()
  await activePage.getByRole("button", { name: "Copy payload", exact: true }).click()
  assert.equal(
    await activePage.evaluate(() => navigator.clipboard.readText()),
    await activePage.getByLabel("Readable payload", { exact: true }).textContent()
  )
  await activePage
    .getByRole("button", { name: "Correct and redrive", exact: true })
    .click()
  const editor = activePage.getByLabel("Validated synthetic replacement JSON")
  const replacement = JSON.parse(await editor.inputValue())
  await editor.fill(
    JSON.stringify({
      ...replacement,
      behavior: "success",
      document: { ...replacement.document, note: "Corrected real synthetic fixture" }
    })
  )
  await activePage
    .getByLabel("Reason (synthetic context only)")
    .fill("Correct synthetic failure")
  await activePage
    .getByLabel("Investigation", { exact: true })
    .selectOption("KnownFailure")
  await activePage.getByLabel("I confirm possible duplicate effects").check()
  await activePage.screenshot({ path: `${output}/corrected-editor.png`, fullPage: false })
  const repairResponse = activePage.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === "/api/jobs/repair" &&
      response.request().method() === "POST",
    { timeout: 8000 }
  )
  await activePage.getByRole("button", { name: "Submit repair", exact: true }).click()
  const repaired = await repairResponse
  assert.equal(repaired.status(), 200)
  const command = Schema.decodeUnknownSync(
    JobRepairCommand,
    strict
  )(repaired.request().postDataJSON())
  assert.equal(command.action, "corrected-redrive")
  assert.deepEqual(command.sandbox, sandbox.ref)
  assert.equal(command.jobId, source.id)
  assert.equal(command.expectedState, source.state)
  assert.equal(command.expectedLifecycleVersion, Number(source.lifecycle_version))
  assert.equal(command.expectedResolutionVersion, 0)
  assert.equal(command.reason, "Correct synthetic failure")
  assert.equal(command.confirmDuplicateEffects, true)
  assert.deepEqual(command.investigation, { _tag: "KnownFailure" })
  assert(!JSON.stringify(command.payload).includes("Corrected real synthetic fixture"))
  const repair = Schema.decodeUnknownSync(JobRepairResult, strict)(await repaired.json())
  assert(repair._tag === "Committed")
  assert.deepEqual(repair.sandbox, sandbox.ref)
  assert.equal(repair.requestId, command.requestId)
  assert.equal(repair.sourceJobId, source.id)
  assert.equal(repair.sourceState, source.state)
  assert.equal(repair.sourceLifecycleVersion, Number(source.lifecycle_version))
  assert.equal(repair.action, command.action)
  assert.equal(repair.problem.activeSuccessorJobId, repair.resultJobId)
  await expect(editor).toHaveCount(0)
  await expect(activePage.getByLabel("Readable payload", { exact: true })).toHaveCount(0)
  await until(
    async () => (await inspectJob(repair.resultJobId)).state === "Completed",
    "corrected successor completed"
  )
  const successor = await inspectJob(repair.resultJobId)
  assert.equal(successor.source_job_id, source.id)
  assert.equal(successor.original_source_job_id, source.id)
  assert.equal(successor.redrive_kind, "CorrectedRedrive")
  assert.deepEqual(await inspectJob(source.id), source)
  await until(async () => {
    const [row] = await sql<{ problem: unknown }>(
      `SELECT problem FROM "${cfg.schema}".job_problems WHERE sandbox_id=$1 AND generation=$2 AND root_job_id=$3`,
      [sandbox.ref.sandboxId, sandbox.ref.generation, source.id]
    )
    if (!row) {
      return false
    }
    const problem = Schema.decodeUnknownSync(JobProblem, strict)(row.problem)
    return (
      problem.state === "Resolved" &&
      problem.resolution?.kind === "SuccessorCompleted" &&
      problem.resolution.successorJobId === successor.id &&
      problem.version === repair.problem.version + 1
    )
  }, "persisted reconciliation names the acknowledged successor")
  await expect(
    activePage.getByRole("button", { name: "Correct and redrive", exact: true })
  ).toHaveCount(0, { timeout: reconciliationTimeout })
  checks.push({
    action: command.action,
    sourceId: source.id,
    successorId: successor.id,
    resolvedVersion: repair.problem.version + 1
  })
  await open(chosen.RetryScheduled, "RetryScheduled", 1280)
  await openFull(chosen.RetryScheduled)
  const scheduled = await inspectJob(chosen.RetryScheduled)
  await activePage.getByRole("button", { name: "Retry now", exact: true }).click()
  const retried = await operator("retry-now", scheduled)
  assert.equal(retried.resultState, "RetryScheduled")
  assert(
    retried.observedAt < Number(scheduled.available_at),
    "retry-now must beat natural eligibility"
  )
  await until(
    async () => (await inspectJob(scheduled.id)).state === "Completed",
    "retry completion"
  )
  assert.equal(
    BigInt((await inspectJob(scheduled.id)).attempts_made),
    BigInt(scheduled.attempts_made) + 1n
  )
  await expect(activePage.getByRole("region", { name: "Job operators" })).toHaveCount(0, {
    timeout: reconciliationTimeout
  })
  checks.push({
    action: "retry-now",
    jobId: scheduled.id,
    originalAvailableAt: Number(scheduled.available_at),
    observedAt: retried.observedAt
  })
  const demoUrl = local.origin + "/demo"
  const demoApi = local.origin + "/api/demo"
  // Observe the browser's own read-only bootstrap, within the client's startup
  // budget. The private page's cookies and any Node fetch cannot satisfy it.
  const demo = await browser.newPage({ viewport: { width: 1280, height: 1000 } })
  page = demo
  demo.setDefaultTimeout(8000)
  demo.on("pageerror", (error) => errors.push(error.message))
  const demoStatuses: number[] = []
  demo.on("response", (response) => {
    if (response.url() === demoApi) {
      demoStatuses.push(response.status())
    }
  })
  checks.push({ publicBootstrapStatuses: demoStatuses })
  const admitted = demo.waitForResponse(
    (response) =>
      response.url() === demoApi &&
      response.request().method() === "GET" &&
      response.ok(),
    { timeout: 45000 }
  )
  const document = await demo.goto(demoUrl)
  assert.equal(document?.status(), 200)
  const view = Schema.decodeUnknownSync(
    SandboxView,
    strict
  )(await (await admitted).json())
  assert.notEqual(view.ref.sandboxId, sandbox.ref.sandboxId)
  assert(Object.values(view.capabilities).every((allowed) => !allowed))
  await expect(
    demo.getByRole("heading", { name: "Background Jobs", exact: true })
  ).toBeVisible()
  await expect(
    demo.getByRole("button", { name: "Create jobs", exact: true })
  ).toHaveCount(0)
  await demo.getByRole("tab", { name: /^Dead\b/ }).click()
  await expect(demo.locator(".job-list tr").first()).toContainText("Dead")
  const row = demo.locator("button[data-job-id]").first()
  await row.click()
  await expect(
    demo.getByRole("heading", { name: "Quick job details", exact: true })
  ).toBeVisible()
  await expect(demo.getByRole("region", { name: "Job operators" })).toHaveCount(0)
  await expect(
    demo.getByRole("region", { name: "Repair and resolution", exact: true })
  ).toHaveCount(0)
  checks.push("real public demo omits private action groups")
  assert.deepEqual(errors, [])
} catch (error) {
  failures.push(error)
  try {
    await page?.screenshot({
      path: `${output}/failure.png`,
      fullPage: true,
      timeout: 2000
    })
  } catch (diagnosticError) {
    failures.push(diagnosticError)
  }
} finally {
  const cleanup = await Promise.allSettled([
    browser?.close(),
    local?.mf.dispose(),
    pool.end()
  ])
  for (const result of cleanup) {
    if (result.status === "rejected") {
      failures.push(result.reason)
    }
  }
  const cleanupEvidence = {
    browserClosed:
      browser !== undefined &&
      cleanup[0].status === "fulfilled" &&
      !browser.isConnected(),
    nativeHostDisposed: local !== undefined && cleanup[1].status === "fulfilled",
    poolEnded: cleanup[2].status === "fulfilled" && pool.totalCount === 0
  }
  writeFileSync(`${output}/cleanup.json`, JSON.stringify(cleanupEvidence))
  writeFileSync(
    `${output}/checkpoint.json`,
    JSON.stringify({ checks, detailResponses, errors }, null, 2)
  )
  if (failures.length === 0) {
    assert(Object.values(cleanupEvidence).every(Boolean))
  }
}
if (failures.length > 0) {
  throw new AggregateError(failures, "Native applicability qualification failed")
}
writeFileSync(
  `${output}/result.json`,
  JSON.stringify({ result: "PASS", version, checks, errors }, null, 2)
)
console.log(JSON.stringify({ result: "PASS", checks: checks.length, version }))
