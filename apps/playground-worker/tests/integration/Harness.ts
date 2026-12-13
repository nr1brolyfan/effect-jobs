// Real PG + local workerd + Chromium integration. Assertions inspect persisted facts.
import assert from "node:assert/strict"
import { writeFileSync } from "node:fs"
import { resolve } from "node:path"
import * as Cookies from "@effect-jobs/playground-contracts/Cookies"
import { JobDetail, JobPage } from "@effect-jobs/playground-contracts/Jobs"
import { SandboxView } from "@effect-jobs/playground-contracts/Sandbox"
import { ScenarioResult, ResetResult, type ScenarioId } from "@effect-jobs/playground-contracts/Scenarios"
import { chromium, type Browser } from "@playwright/test"
import { Effect, Schema } from "effect"
import { Pool } from "pg"
import * as Observations from "../native/ObservationClient.ts"
import { names } from "../native/ObservationContract.ts"
import { browserTransport } from "./BrowserTransport.ts"
import { readQualificationConfiguration } from "./Configuration.ts"
import { createLocal } from "./Local.ts"
const root = resolve(import.meta.dirname, "../../../..")
const evidence = resolve(root, process.env.PLAYGROUND_EVIDENCE_DIRECTORY ?? ".toolchain/integration")
const { migrations }: typeof import("./SchemaEntry.js") = await import(`${evidence}/Migrations.mjs`)
const cfg = readQualificationConfiguration()
const scenarioResult = Schema.decodeUnknownSync(ScenarioResult)
const isPage = Schema.is(JobPage)
const isDetail = Schema.is(JobDetail)

const pool = new Pool({
  host: "127.0.0.1",
  port: cfg.port,
  user: cfg.user,
  password: cfg.password,
  database: cfg.database,
  connectionTimeoutMillis: 2000,
  statement_timeout: 5000
})

const schema = cfg.schema

const report: {
  at: string
  checks: { name: string; at: string }[]
  observations: Record<string, unknown>
  hosted: "NotTested"
  runtime: string
  status?: "PASS" | "FAIL"
  failureClass?: string
  assertion?: { actual: unknown; expected: unknown; operator: string }
  frames?: string[]
  remainingSessions?: number
  finishedAt?: string
} = {
  at: new Date().toISOString(),
  checks: [],
  observations: {},
  hosted: "NotTested",
  runtime: process.version
}

const sql = async (text: string, values: unknown[] = []) => (await pool.query(text, values)).rows
const check = (name: string) => report.checks.push({ name, at: new Date().toISOString() })

const until = async (test: () => boolean | Promise<boolean>, label: string, budget = 15000) => {
  const deadline = Date.now() + budget

  for (;;) {
    if (await test()) {
      return
    }

    if (Date.now() >= deadline) {
      throw new Error(label)
    }

    await new Promise((done) => setTimeout(done, 250))
  }
}

let host: Awaited<ReturnType<typeof createLocal>> | undefined
let browser: Browser | undefined

try {
  assert.match((await sql("SHOW server_version"))[0].server_version, /^16\.15/)
  await sql("CREATE EXTENSION pg_stat_statements")
  await sql(`CREATE SCHEMA "${schema}"`)

  for (const migration of migrations(schema)) {
    await sql(migration.sql)
  }

  const quotaSchema = `${schema}_quota`
  await sql(`CREATE SCHEMA "${quotaSchema}"`)

  for (const migration of migrations(quotaSchema)) {
    await sql(migration.sql)
  }

  const { qualify }: typeof import("./QuotaProbe.js") = await import(`${evidence}/QuotaProbe.mjs`)
  report.observations.nonlocalQuota = await Effect.runPromise(qualify({ ...cfg, schema: quotaSchema }))
  check("production nonlocal cap100 refusal / exact persistence / unknown receipt no replay")
  const local = await createLocal(cfg, { instrument: true, localPrivate: true })
  host = local

  const queues = async () => {
    const observed = await Observations.read(local.origin)

    assert.deepEqual(
      observed.map((row) => row.name),
      names
    )

    return observed
  }

  const cookieNames = Cookies.names(local.origin, true)

  const dispatch = (path: string, options: RequestInit = {}) =>
    local.mf.dispatchFetch(local.origin + path, options)

  const post = (path: string, cookie?: string, token = "", body?: unknown) =>
    dispatch(path, {
      method: "POST",
      headers: {
        Origin: local.origin,
        "Content-Type": "application/json",
        ...(cookie ? { Cookie: cookie, "X-Playground-CSRF": token } : {})
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    })

  const issue = async () => {
    const response = await post("/api/sandbox/issue")
    assert.equal(response.status, 200)
    const cookies = response.headers.getSetCookie()

    assert(
      cookies.some(
        (value) =>
          value.includes("HttpOnly") &&
          !value.includes("; Secure") &&
          value.startsWith(cookieNames.credential + "=") &&
          value.includes("SameSite=Strict")
      )
    )

    const cookie = cookies.map((value) => value.split(";")[0]).join("; ")

    const token = cookies
      .find((value) => value.startsWith(cookieNames.csrf + "="))
      ?.split(";")[0]
      ?.split("=")[1]

    assert(token)

    return { sandbox: Schema.decodeUnknownSync(SandboxView)(await response.json()), cookie, token }
  }

  assert.equal(
    (
      await dispatch("/api/sandbox/issue", {
        method: "POST",
        headers: { Origin: "https://foreign.invalid", "Content-Type": "application/json" }
      })
    ).status,
    400
  )

  const a = await issue(),
    b = await issue()

  const run = async (who: typeof a, id: string, scenario: ScenarioId = "success", count = 6) => {
    const response = await post("/api/scenarios", who.cookie, who.token, {
      sandbox: who.sandbox.ref,
      requestId: id,
      scenario,
      count
    })

    const result = scenarioResult(await response.json())
    assert.equal(response.status, 200)
    assert.equal(result._tag, "Committed")

    return result
  }

  const describe = (who: typeof a) => post("/api/sandbox", who.cookie, who.token)

  const query = (who: typeof a, extra = "") =>
    `/api/jobs?sandboxId=${who.sandbox.ref.sandboxId}&generation=${who.sandbox.ref.generation}&limit=5${extra}`

  assert.equal((await post("/api/scenarios", a.cookie, "wrong", {})).status, 400)
  assert.equal((await dispatch(query(a), { headers: { Cookie: b.cookie } })).status, 404)
  // Issuance now admits one six-job traffic batch. Freeze its next admission
  // while measuring the explicit command, then retain the exact +6/+1/+1 oracle.
  const originalNextGeneration = await sql(`SELECT sandbox_id,next_generation_at FROM "${schema}".sandboxes`)
  await sql(`UPDATE "${schema}".sandboxes SET next_generation_at=expires_at`)

  const beforeCommand = (
    await sql(
      `SELECT (SELECT count(*) FROM "${schema}".associations WHERE sandbox_id=$1) AS jobs,(SELECT count(*) FROM "${schema}".command_receipts WHERE sandbox_id=$1) AS receipts,(SELECT count(*) FROM "${schema}".command_admission WHERE sandbox_id=$1) AS admissions`,
      [a.sandbox.ref.sandboxId]
    )
  )[0]

  assert.deepEqual(Object.values(beforeCommand).map(Number), [6, 1, 1])
  const initial = await run(a, "http-atomic")
  const replay = await run(a, "http-atomic")
  assert.deepEqual(replay.jobIds, initial.jobIds)

  const receipt = await post("/api/scenarios/receipt", a.cookie, a.token, {
    sandbox: a.sandbox.ref,
    requestId: "http-atomic"
  })

  const received = scenarioResult(await receipt.json())
  assert.equal(received._tag, "Committed")
  assert.deepEqual(received.jobIds, initial.jobIds)

  const counts = (
    await sql(
      `SELECT (SELECT count(*) FROM "${schema}".associations WHERE sandbox_id=$1) AS jobs,(SELECT count(*) FROM "${schema}".command_receipts WHERE sandbox_id=$1) AS receipts,(SELECT count(*) FROM "${schema}".command_admission WHERE sandbox_id=$1) AS admissions`,
      [a.sandbox.ref.sandboxId]
    )
  )[0]

  assert.deepEqual(
    Object.values(counts).map((value, index) => Number(value) - Number(Object.values(beforeCommand)[index])),
    [6, 1, 1]
  )

  check("actual HTTP guarded command / atomic jobs associations receipt / exact replay")
  const view = await describe(a)
  assert.equal(view.status, 200)

  await until(
    async () =>
      (
        await sql(`SELECT count(*)::int AS n FROM "${schema}".jobs WHERE id=ANY($1) AND state='Completed'`, [
          initial.jobIds
        ])
      )[0].n === 6,
    "four queues did not complete six real handlers"
  )

  check("four registered native DOs / automatic local alarms / six real handlers")

  const list = async (extra = "") => {
    const body: unknown = await (await dispatch(query(a, extra), { headers: { Cookie: a.cookie } })).json()
    assert(isPage(body))

    return body
  }

  const first = await list()
  assert.equal(first.items.length, 5)
  assert(first.nextCursor)
  assert(!/ciphertext|fingerprint|payload|leaseToken|synthetic private export/.test(JSON.stringify(first)))

  const second = await list(`&cursor=${first.nextCursor}`)

  assert.equal(second.items.length, 5)
  assert(second.nextCursor)

  const third = await list(`&cursor=${second.nextCursor}`)

  assert.equal(third.items.length, 2)
  assert.equal(third.nextCursor, null)
  const pages = [...first.items, ...second.items, ...third.items]
  assert.equal(new Set(pages.map((job) => job.jobId)).size, 12)
  assert(initial.jobIds.every((id) => pages.some((job) => job.jobId === id)))
  assert(!first.items.some((job) => second.items.some((other) => other.jobId === job.jobId)))

  const privateJob = (
    await sql(
      `SELECT id FROM "${schema}".jobs WHERE kind='playground.synthetic-document-export' AND id=ANY($1)`,
      [initial.jobIds]
    )
  )[0]

  const detail: unknown = await (
    await dispatch(
      `/api/jobs/detail?sandboxId=${a.sandbox.ref.sandboxId}&generation=1&jobId=${privateJob.id}`,
      { headers: { Cookie: a.cookie } }
    )
  ).json()

  assert(isDetail(detail))
  assert.equal(detail.job.jobId, privateJob.id)
  assert(!/ciphertext|fingerprint|payload|leaseToken/.test(JSON.stringify(detail.job)))
  assert(!/Receipt and itemized invoice|synthetic private export v1|leaseToken/.test(JSON.stringify(detail)))
  assert.equal(detail.payload._tag, "Available")
  assert.equal(detail.payload.encryption, "SyntheticDocumentV1")

  const [storedPayload] = await sql(`SELECT payload FROM "${schema}".job_payloads WHERE job_id=$1`, [
    privateJob.id
  ])

  assert.deepEqual(detail.payload.encoded, JSON.parse(Buffer.from(storedPayload.payload).toString("utf8")))
  check("real SELECT-only projection / keyset pages / private detail / no decrypt on list")

  browser = await chromium.launch({
    headless: true,
    args: ["--ignore-certificate-errors"]
  })

  const context = await browser.newContext({ ignoreHTTPSErrors: true })
  const page = await context.newPage()

  const transport = browserTransport()
  await transport.observe(page)
  const readyFrames = () => transport.liveFrames.filter((frame) => frame.kind === "ready").length
  const changedFrames = () => transport.liveFrames.filter((frame) => frame.reason === "jobs-changed").length
  let describes = 0

  page.on("request", (req) => {
    if (req.url().endsWith("/api/sandbox")) {
      describes++
    }
  })

  await page.goto(local.origin + "/jobs")
  await page.getByRole("heading", { name: "Background Jobs", exact: true }).waitFor()
  await until(() => readyFrames() > 0, "browser received no live ready frame", 10000)
  await page.getByRole("button", { name: "Create jobs", exact: true }).click()
  await page.getByLabel("Jobs (1–10)").fill("6")
  await page.getByRole("button", { name: "Run scenario", exact: true }).click()
  await page.getByText(/Enqueue acknowledged for/).waitFor()
  await page.locator(".job-list .job-id").first().waitFor()

  await until(
    async () =>
      (await page.locator(".job-list .status-cell").allTextContents()).some((text) =>
        text.includes("Completed")
      ),
    "browser did not reconcile persisted completion",
    15000
  )

  await page.locator(".job-list .job-id").first().click()

  await page
    .getByRole("dialog", { name: "Quick job details", exact: true })
    .locator("summary")
    .filter({ hasText: "Identity & execution policy" })
    .click()

  await page.getByText("Retry delay", { exact: true }).waitFor()
  await page.getByRole("button", { name: "Close job details", exact: true }).click()

  assert.equal(
    await page.evaluate((name) => document.cookie.includes(name + "="), cookieNames.credential),
    false
  )

  page.once("dialog", (dialog) => dialog.accept())
  await page.getByRole("button", { name: "Reset my sandbox" }).click()
  await page.locator(".sandbox-scope").filter({ hasText: "generation 2" }).waitFor({ timeout: 10000 })
  const readsBeforeDisconnect = transport.counts.reads
  await context.setOffline(true)
  await page.waitForTimeout(500)
  await context.setOffline(false)

  await until(
    () => transport.counts.reads > readsBeforeDisconnect,
    "browser did not reconcile after reconnect",
    10000
  )

  await until(() => transport.counts.sockets >= 2, "reset did not reconnect live scope", 10000)
  const secondPage = await context.newPage()
  await secondPage.goto(local.origin + "/jobs")
  await secondPage.getByRole("heading", { name: "Background Jobs", exact: true }).waitFor()
  await secondPage.close()

  await until(() => readyFrames() >= 2, "new scope did not deliver live ready", 10000)
  await until(() => changedFrames() > 0, "no post-commit live invalidation received", 10000)
  const { reads, sockets } = transport.counts

  report.observations.browser = {
    reads,
    describes,
    webSockets: sockets,
    readyFrames: readyFrames(),
    changedFrames: changedFrames(),
    viewers: 2,
    chromium: browser.version(),
    reconnectRead: reads > readsBeforeDisconnect
  }

  assert(sockets > 0)
  await page.screenshot({ path: `${evidence}/browser.png`, fullPage: true })
  check("actual Chromium UI/read/command/detail/reset/live")
  await context.close()
  // Keep authorized viewers alive during retry and unknown recovery; heartbeat kicks every queue.
  let heartbeatError: unknown

  const heartbeat = setInterval(() => {
    void Promise.all([describe(a), describe(b)]).catch((error) => {
      heartbeatError = error
    })
  }, 5000)

  try {
    const retry = await run(a, "http-retry", "retry-then-success")

    await until(
      async () =>
        (
          await sql(
            `SELECT count(*)::int AS n FROM "${schema}".jobs WHERE id=ANY($1) AND state='Completed' AND attempts_made=2`,
            [retry.jobIds]
          )
        )[0].n === 6,
      "retry did not persist then complete",
      140000
    )

    const dead = await run(b, "http-dead", "terminal-failure")

    await until(
      async () =>
        (
          await sql(`SELECT count(*)::int AS n FROM "${schema}".jobs WHERE id=ANY($1) AND state='Dead'`, [
            dead.jobIds
          ])
        )[0].n === 6,
      "terminal scenario not persisted"
    )

    const unknown = await run(b, "http-unknown", "unknown-outcome")

    await until(
      async () =>
        (
          await sql(`SELECT count(*)::int AS n FROM "${schema}".jobs WHERE id=ANY($1) AND state='Active'`, [
            unknown.jobIds
          ])
        )[0].n === 6,
      "unknown not Active"
    )

    await until(
      async () =>
        (
          await sql(
            `SELECT count(*)::int AS n FROM "${schema}".jobs WHERE id=ANY($1) AND state='Completed' AND stalled_count=1`,
            [unknown.jobIds]
          )
        )[0].n === 6,
      "unknown recovery did not complete",
      110000
    )

    assert.equal(
      (
        await sql(`SELECT max(invocations) AS n FROM "${schema}".provider_ledger WHERE job_id=ANY($1)`, [
          unknown.jobIds
        ])
      )[0].n,
      2
    )

    assert.equal(heartbeatError, undefined)
    check("integrated persisted retry/dead/unknown/lease recovery / idempotent provider ledger")
  } finally {
    clearInterval(heartbeat)
  }

  for (const row of originalNextGeneration) {
    await sql(`UPDATE "${schema}".sandboxes SET next_generation_at=$2 WHERE sandbox_id=$1`, [
      row.sandbox_id,
      row.next_generation_at
    ])
  }

  const old = a.sandbox.ref

  const reset = await post("/api/sandbox/reset", a.cookie, a.token, {
    sandbox: old,
    requestId: "reset-http"
  })

  assert.equal(reset.status, 200)
  const resetResult = Schema.decodeUnknownSync(ResetResult)(await reset.json())
  assert.equal(resetResult._tag, "Committed")
  a.sandbox = { ...a.sandbox, ref: resetResult.current }

  assert.equal(
    (
      await post("/api/scenarios", a.cookie, a.token, {
        sandbox: old,
        requestId: "stale-http",
        scenario: "success",
        count: 1
      })
    ).status,
    409
  )

  const resetReceipt = await post("/api/sandbox/reset/receipt", a.cookie, a.token, {
    sandbox: old,
    requestId: "reset-http"
  })

  assert.equal(resetReceipt.status, 200)

  assert(
    (
      await sql(
        `SELECT count(*)::int AS n FROM "${schema}".associations WHERE sandbox_id=$1 AND generation=1`,
        [old.sandboxId]
      )
    )[0].n >= 12
  )

  check("reset fences old generation / retains jobs and quota / old exact receipt")
  const { delayed }: typeof import("./Admit.js") = await import(`${evidence}/Admit.mjs`)

  const credential = a.cookie
    .split("; ")
    .find((part) => part.startsWith(cookieNames.credential + "="))
    ?.split("=")[1]

  assert(credential)
  const delayedId = await Effect.runPromise(delayed(cfg, credential, "delayed-native"))
  assert.equal((await sql(`SELECT state FROM "${schema}".jobs WHERE id=$1`, [delayedId]))[0].state, "Pending")
  await sql(`UPDATE "${schema}".sandboxes SET viewer_until=1 WHERE sandbox_id=$1`, [a.sandbox.ref.sandboxId])
  await describe(b)

  await until(
    async () =>
      (await sql(`SELECT state FROM "${schema}".jobs WHERE id=$1`, [delayedId]))[0].state === "Completed",
    "admitted unattended delayed work did not complete",
    8000
  )

  check(
    "public native enqueue fixture / delayed scheduling / another sandbox viewer permits admitted unattended work"
  )

  // Larger bounded retained backlog; no lifecycle SQL mutation or deletions.
  await sql(`UPDATE "${schema}".sandboxes SET next_generation_at=expires_at`)

  const beforeCost = (
    await sql(
      "SELECT sum(calls)::bigint AS calls, sum(total_exec_time)::float8 AS millis FROM pg_stat_statements WHERE dbid=(SELECT oid FROM pg_database WHERE datname=current_database())"
    )
  )[0]

  const beforeQueues = await queues()
  const larger: string[] = []
  let mutationPage: JobPage | undefined

  for (let batch = 0; batch < 12; batch++) {
    const retained = Number(
      (
        await sql(`SELECT retained_jobs FROM "${schema}".sandboxes WHERE sandbox_id=$1`, [
          a.sandbox.ref.sandboxId
        ])
      )[0].retained_jobs
    )

    if (retained === 100) {
      break
    }

    const result = await run(a, `backlog-${batch}`, "success", Math.min(10, 100 - retained))
    larger.push(...result.jobIds)

    if (batch === 0) {
      mutationPage = await list()
    } else if (batch === 1) {
      assert(mutationPage?.nextCursor)
      const afterMutation = await list(`&cursor=${mutationPage.nextCursor}`)

      assert(!mutationPage.items.some((job) => afterMutation.items.some((next) => job.jobId === next.jobId)))
      const last = mutationPage.items.at(-1)
      assert(last && afterMutation.items.length > 0)
      assert(afterMutation.items.every((job) => job.jobId > last.jobId))
      check("real keyset pagination retained across concurrent admission and lifecycle mutation")
    }
  }

  assert(larger.length >= 50)

  await until(
    async () =>
      (
        await sql(`SELECT count(*)::int AS n FROM "${schema}".jobs WHERE id=ANY($1) AND state='Completed'`, [
          larger
        ])
      )[0].n === larger.length,
    "bounded backlog not completed",
    25000
  )

  const boundarySnapshot = async () =>
    (
      await sql(
        `SELECT retained_jobs::int AS retained,
          (SELECT count(*)::int FROM "${schema}".associations WHERE sandbox_id=$1) AS jobs,
          (SELECT count(*)::int FROM "${schema}".command_receipts WHERE sandbox_id=$1) AS receipts,
          (SELECT count(*)::int FROM "${schema}".command_admission WHERE sandbox_id=$1) AS admissions
          FROM "${schema}".sandboxes WHERE sandbox_id=$1`,
        [a.sandbox.ref.sandboxId]
      )
    )[0]

  const beforeBoundary = await boundarySnapshot()
  assert.equal(beforeBoundary.retained, 100)
  assert.equal(beforeBoundary.jobs, 100)

  const aboveBoundaryCommand = {
    sandbox: a.sandbox.ref,
    requestId: "local-private-above100",
    scenario: "success",
    count: 1
  }

  const admitted = await post("/api/scenarios", a.cookie, a.token, aboveBoundaryCommand)
  assert.equal(admitted.status, 200)
  const aboveBoundary = scenarioResult(await admitted.json())
  assert.equal(aboveBoundary._tag, "Committed")
  assert.equal(aboveBoundary.requestId, aboveBoundaryCommand.requestId)
  assert.deepEqual(aboveBoundary.sandbox, a.sandbox.ref)
  assert.equal(aboveBoundary.jobIds.length, 1)
  assert(aboveBoundary.jobIds[0] && !larger.includes(aboveBoundary.jobIds[0]))
  const afterBoundary = await boundarySnapshot()

  assert.deepEqual(afterBoundary, {
    retained: 101,
    jobs: 101,
    receipts: beforeBoundary.receipts + 1,
    admissions: beforeBoundary.admissions + 1
  })

  const exactReceipt = await post("/api/scenarios/receipt", a.cookie, a.token, {
    sandbox: a.sandbox.ref,
    requestId: aboveBoundaryCommand.requestId
  })

  assert.equal(exactReceipt.status, 200)
  assert.deepEqual(await exactReceipt.json(), aboveBoundary)
  const replayBoundary = await post("/api/scenarios", a.cookie, a.token, aboveBoundaryCommand)
  assert.equal(replayBoundary.status, 200)
  assert.deepEqual(await replayBoundary.json(), aboveBoundary)
  assert.deepEqual(await boundarySnapshot(), afterBoundary)

  const [storedBoundary] = await sql(
    `SELECT r.receipt,j.id,p.job_id FROM "${schema}".command_receipts r
      JOIN "${schema}".associations a USING(sandbox_id,generation)
      JOIN "${schema}".jobs j ON j.id=a.job_id
      JOIN "${schema}".job_payloads p ON p.job_id=j.id
      WHERE r.sandbox_id=$1 AND r.request_id=$2 AND j.id=$3`,
    [a.sandbox.ref.sandboxId, aboveBoundaryCommand.requestId, aboveBoundary.jobIds[0]]
  )

  assert.deepEqual(storedBoundary.receipt.command, aboveBoundaryCommand)
  assert.deepEqual(storedBoundary.receipt.result, aboveBoundary)
  assert.equal(storedBoundary.id, aboveBoundary.jobIds[0])
  assert.equal(storedBoundary.job_id, aboveBoundary.jobIds[0])

  await until(
    async () =>
      (await sql(`SELECT state FROM "${schema}".jobs WHERE id=$1`, [...aboveBoundary.jobIds]))[0].state ===
      "Completed",
    "local-private job above100 not completed"
  )

  const afterCost = (
    await sql(
      "SELECT sum(calls)::bigint AS calls, sum(total_exec_time)::float8 AS millis FROM pg_stat_statements WHERE dbid=(SELECT oid FROM pg_database WHERE datname=current_database())"
    )
  )[0]

  const afterQueues = await queues()

  report.observations.backlog = {
    inserted: larger.length,
    workloadSize: 100,
    localPrivateBoundary: {
      before: beforeBoundary,
      after: afterBoundary,
      jobIds: aboveBoundary.jobIds
    },
    queryCalls: Number(afterCost.calls) - Number(beforeCost.calls),
    queryMillis: afterCost.millis - beforeCost.millis,
    queueAlarmCallbacks: afterQueues.map((q, i) => q.calls - beforeQueues[i]!.calls),
    queueActivations: afterQueues.map((q, i) => q.activations - beforeQueues[i]!.activations)
  }

  const filtered = await list("&state=Completed&name=playground.welcome-email")
  assert(filtered.items.length > 0)

  assert(
    filtered.items.every(
      (job) => job.state === "Completed" && job.catalog.name === "playground.welcome-email"
    )
  )

  if (filtered.nextCursor) {
    assert.equal(
      (
        await dispatch(query(a, `&state=Dead&name=playground.welcome-email&cursor=${filtered.nextCursor}`), {
          headers: { Cookie: a.cookie }
        })
      ).status,
      400
    )
  }

  check(
    "bounded100 workload / local-private admission above100 / exact receipt and atomic increment / filters / measured PG and DO costs"
  )

  // One authorized viewer keeps all four shared queues alive; zero viewers retires all.
  await sql(`UPDATE "${schema}".sandboxes SET viewer_until=1`)
  await describe(b)
  const alive = await queues()
  assert.equal(alive.length, 4)
  assert(alive.every((queue) => queue.alarm !== null))
  await sql(`UPDATE "${schema}".sandboxes SET viewer_until=1`)

  await until(
    async () => (await queues()).every((queue) => queue.alarm === null),
    "all shared queues did not retire",
    8000
  )

  const authority = () =>
    sql(
      `SELECT sandbox_id,generation,retained_jobs,next_generation_at FROM "${schema}".sandboxes ORDER BY sandbox_id`
    )

  const lifecycle = () =>
    sql(
      `SELECT count(*)::int AS jobs, coalesce(sum(lifecycle_version),0)::text AS versions FROM "${schema}".jobs`
    )

  const authorityBefore = await authority()
  const rowsBefore = await lifecycle()
  await new Promise((done) => setTimeout(done, 600))
  assert.deepEqual(await lifecycle(), rowsBefore)
  assert.deepEqual(await authority(), authorityBefore)

  const retired = await queues()
  assert.equal(retired.length, alive.length)
  assert(retired.every((queue, i) => queue.alarm === null && queue.calls > alive[i]!.calls))
  report.observations.retired = retired
  report.observations.noGenerationOrDrain = true
  await describe(b)
  const resumed = await queues()
  assert.equal(resumed.length, retired.length)
  assert(resumed.every((queue) => queue.alarm !== null))
  assert(resumed.every((queue, i) => queue.activations > retired[i]!.activations))
  report.observations.resumed = resumed
  await sql(`UPDATE "${schema}".sandboxes SET expires_at=1 WHERE sandbox_id=$1`, [b.sandbox.ref.sandboxId])
  assert.equal((await describe(b)).status, 401)
  assert.equal((await dispatch(query(b), { headers: { Cookie: b.cookie } })).status, 401)
  check("global last-viewer retirement / describe resumes ALL four queues / DB-time expiry")
  report.status = "PASS"
} catch (error) {
  report.status = "FAIL"
  report.failureClass = error instanceof Error ? error.name : typeof error

  if (error instanceof assert.AssertionError) {
    report.assertion = {
      actual: error.actual,
      expected: error.expected,
      operator: error.operator
    }
  }

  report.frames = String(error instanceof Error ? (error.stack ?? "") : "")
    .split("\n")
    .filter((line) => line.trim().startsWith("at "))
    .map((line) => line.replace(/postgres[^ ]*/g, "[redacted]"))

  process.exitCode = 1
} finally {
  if (browser) {
    await browser.close()
  }

  await host?.mf.dispose()

  report.remainingSessions = (
    await sql(
      "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid()"
    )
  )[0].n

  if (report.remainingSessions !== 0) {
    report.status = "FAIL"
    process.exitCode = 1
  }

  await pool.end()
  report.finishedAt = new Date().toISOString()
  writeFileSync(`${evidence}/integrated-receipt.json`, JSON.stringify(report, null, 2) + "\n")
  console.log(JSON.stringify(report))
}
