import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { readFileSync, writeFileSync, mkdirSync } from "node:fs"
import { createServer } from "node:http"
import { createRequire } from "node:module"
import { connect } from "node:net"
import { resolve } from "node:path"
import {
  JobRepairCommand,
  JobResolutionCommand,
  JobRepairReceiptRequest,
  JobRepairResult,
  JobResolutionResult
} from "@effect-jobs/playground-contracts/Repairs"
import { Schema } from "effect"
// Adapted from the original UPVE-2177/2179 browser reproduction.
// Production Dashboard + drawer + repair slot with synthetic HTTP; no PG.
// The defect oracle is now ordinary pointer access and acknowledged commands.
const root = resolve(import.meta.dirname, "../../../../..")
const require = createRequire(resolve(root, "apps/playground-worker/package.json"))
const { chromium, expect } = require("@playwright/test") as typeof import("@playwright/test")
const output = resolve(root, ".toolchain/t1/composition")
mkdirSync(output, { recursive: true })
const script = readFileSync(resolve(root, "apps/playground/dist/Client.js"))
const css = readFileSync(resolve(root, "apps/playground/dist/Jobs.css"))

const sandbox = {
  ref: { sandboxId: "review-sandbox", generation: 1 },
  expiresAt: Date.now() + 120000,
  capabilities: {
    runScenario: true,
    resetSandbox: true,
    retryJob: true,
    cancelJob: true,
    redriveJob: true
  }
}

const job = {
  jobId: "review-dead",
  catalog: {
    queue: "playground-communications",
    name: "playground.welcome-email",
    version: 1
  },
  state: "Dead",
  availableAt: Date.now() - 2000,
  updatedAt: Date.now() - 1000,
  completedAt: Date.now() - 1000,
  finalizedAttempts: 1,
  stalledCount: 0,
  lifecycleVersion: 2,
  lastFailureCode: "fake_provider_terminal_rejected"
}

const problem = {
  rootJobId: "review-root",
  state: "Open",
  version: 3,
  updatedAt: job.updatedAt,
  activeSuccessorJobId: job.jobId,
  outcomeKnowledge: "KnownFailure",
  resolution: null
}

const detail = {
  sandbox: sandbox.ref,
  job,
  producer: {
    operation: "playground.synthetic",
    operationId: "review-command",
    slot: "welcome-email"
  },
  policy: {
    leaseDurationMillis: 90000,
    attemptTimeoutMillis: 30000,
    maxFinalizedAttempts: 3,
    maxStalledCount: 1,
    retrySchedule: { _tag: "FixedDelayV1", delayMillis: 5000 },
    completedRetention: { _tag: "Duration", millis: 7776000000 },
    deadRetention: { _tag: "Forever" }
  },
  relations: {
    syntheticActor: "demo-customer",
    syntheticOrderId: "demo-order-a",
    syntheticTenant: "demo-tenant-a"
  },
  createdAt: null,
  payload: {
    _tag: "Available",
    formatVersion: 1,
    catalog: job.catalog,
    encoded: {
      sandbox: sandbox.ref,
      version: 1,
      seed: 123,
      sequence: 1,
      behavior: "dead",
      actor: "demo-customer",
      tenant: "demo-tenant-a",
      order: "demo-order-a"
    },
    validation: "Valid",
    encryption: "None"
  },
  result: { _tag: "Unavailable", reason: "not-stored" },
  history: { coverage: "RetainedFacts", attempts: null, items: [], nextCursor: null },
  provider: {
    source: "synthetic-postgresql",
    accepted: false,
    invocations: 1,
    observedAt: null
  },
  lineage: {
    sourceJobId: problem.rootJobId,
    originalSourceJobId: problem.rootJobId,
    kind: "Redrive"
  },
  problem,
  related: { items: [], nextCursor: null },
  eligibility: {
    redrive: { enabled: true, reason: null },
    correctedRedrive: { enabled: true, reason: null }
  }
}

const pageData = {
  sandbox: sandbox.ref,
  items: [job],
  nextCursor: null,
  filteredTotal: 1,
  stats: {
    total: 1,
    Pending: 0,
    RetryScheduled: 0,
    Active: 0,
    Completed: 0,
    Cancelled: 0,
    Dead: 1,
    Isolated: 0
  },
  attentionStats: { Open: 1, InProgress: 0, Resolved: 0, needsAttention: 1 }
}

const strict = { onExcessProperty: "error" } as const

const requests: Array<{
    path: string
    command: JobRepairCommand | JobResolutionCommand
  }> = [],
  receipts: Array<{
    path: string
    request: JobRepairReceiptRequest
    result: JobRepairResult | JobResolutionResult
  }> = [],
  checks: unknown[] = [],
  errors: unknown[] = []

const committed = new Map<string, { path: string; result: JobRepairResult | JobResolutionResult }>()

const handle = async (req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => {
  const path = new URL(req.url ?? "/", "http://localhost").pathname

  if (path === "/Client.js" || path === "/Jobs.css") {
    res.setHeader("Content-Type", path.endsWith(".js") ? "text/javascript" : "text/css")
    res.end(path.endsWith(".js") ? script : css)

    return
  }

  if (path === "/jobs" || path.startsWith("/jobs/")) {
    res.setHeader("Content-Type", "text/html")

    res.end(
      '<!doctype html><html lang="en"><head><title>Repair composition</title><link rel="stylesheet" href="/Jobs.css"></head><body><main id="jobs"></main><script type="module" src="/Client.js"></script></body></html>'
    )

    return
  }

  res.setHeader("Content-Type", "application/json")

  if (path === "/api/sandbox" || path === "/api/sandbox/issue") {
    res.end(JSON.stringify(sandbox))
  } else if (path === "/api/jobs") {
    res.end(JSON.stringify(pageData))
  } else if (path === "/api/jobs/detail") {
    res.end(JSON.stringify(detail))
  } else if (
    req.method === "POST" &&
    (path === "/api/jobs/repair" ||
      path === "/api/jobs/resolution" ||
      path === "/api/jobs/repair/receipt" ||
      path === "/api/jobs/resolution/receipt")
  ) {
    assert.equal(req.url, path)
    assert.equal(req.headers["content-type"], "application/json")
    let body = ""

    for await (const chunk of req) {
      body += chunk
    }

    const raw: unknown = JSON.parse(body)

    if (path === "/api/jobs/repair/receipt" || path === "/api/jobs/resolution/receipt") {
      const request = Schema.decodeUnknownSync(JobRepairReceiptRequest, strict)(raw)
      const stored = committed.get(request.requestId)
      assert.equal(stored?.path, path, "receipt must address the same command kind")
      assert(stored)
      assert.deepEqual(request.sandbox, sandbox.ref)
      receipts.push({ path, request, result: stored.result })
      res.end(JSON.stringify(stored.result))
    } else {
      const command =
        path === "/api/jobs/resolution"
          ? Schema.decodeUnknownSync(JobResolutionCommand, strict)(raw)
          : Schema.decodeUnknownSync(JobRepairCommand, strict)(raw)

      requests.push({ path, command })
      assert.deepEqual(command.sandbox, sandbox.ref)
      assert(!committed.has(command.requestId), "duplicate command identity")
      const observedAt = Date.now()
      const resolving = "rootJobId" in command

      const result = {
        _tag: "Committed",
        sandbox: command.sandbox,
        requestId: command.requestId,
        observedAt,
        problem: {
          ...problem,
          version: problem.version + 1,
          state: resolving ? "Resolved" : "InProgress",
          activeSuccessorJobId: resolving ? null : "review-successor",
          resolution: resolving
            ? {
                kind: command.action === "manual-close" ? "ManualClose" : "OperatorReconciled",
                reason: command.reason,
                observedAt,
                successorJobId: null
              }
            : null
        },
        ...(resolving
          ? {}
          : {
              action: command.action,
              sourceJobId: command.jobId,
              sourceState: command.expectedState,
              sourceLifecycleVersion: command.expectedLifecycleVersion,
              resultJobId: "review-successor"
            })
      }

      committed.set(command.requestId, {
        path: `${path}/receipt`,
        result: resolving
          ? Schema.decodeUnknownSync(JobResolutionResult, strict)(result)
          : Schema.decodeUnknownSync(JobRepairResult, strict)(result)
      })

      res.writeHead(202).end(
        JSON.stringify({
          _tag: "OutcomeUnknown",
          sandbox: command.sandbox,
          requestId: command.requestId
        })
      )
    }
  } else {
    res.statusCode = 404
    res.end('{"code":"not-found"}')
  }
}

const server = createServer((req, res) => {
  void handle(req, res).catch((error: unknown) => {
    errors.push(error)
    res.writeHead(500).end()
  })
})

await new Promise<void>((done) => server.listen(0, "127.0.0.1", done))
const port = (server.address() as import("node:net").AddressInfo).port
let browser: import("@playwright/test").Browser | undefined

try {
  browser = await chromium.launch({
    headless: true,
    ...(process.env.UI_CHROMIUM_PATH ? { executablePath: process.env.UI_CHROMIUM_PATH } : {})
  })

  const page = await browser.newPage({ viewport: { width: 1280, height: 1000 } })
  page.setDefaultTimeout(3500)
  page.on("pageerror", (error) => errors.push(error.message))

  const open = async (surface: string) => {
    await page.goto(`http://127.0.0.1:${port}/jobs`)
    await page.getByRole("button", { name: job.jobId, exact: true }).click()
    await expect(page.getByRole("heading", { name: "Quick job details", exact: true })).toBeVisible()

    if (surface === "full") {
      await page.getByRole("button", { name: "Open full details", exact: true }).click()
      await expect(page.getByRole("heading", { name: "Job details", exact: true })).toBeVisible()
    }
  }

  for (const surface of ["drawer", "full"]) {
    for (const [triggerName, action, returnToList = false] of [
      ["Redrive as new job", "redrive"],
      ["Correct and redrive", "corrected-redrive"],
      ["Correct and redrive", "corrected-redrive", true],
      ["Close problem", "manual-close"],
      ["Reconcile applied effect", "reconcile-applied"]
    ] as const) {
      await open(surface)
      const before = requests.length
      const trigger = page.getByRole("button", { name: triggerName, exact: true })

      for (const cancel of ["button", "Escape"]) {
        await trigger.click()
        const reason = page.getByLabel("Reason (synthetic context only)")
        await reason.click()
        await reason.fill("Cancel only this confirmation")

        if (cancel === "button") {
          await page.getByRole("button", { name: "Keep current problem", exact: true }).click()
        } else {
          await page.keyboard.press("Escape")
        }

        await expect(reason).toHaveCount(0)
        await expect(trigger).toBeFocused()

        await expect(
          page.getByRole("heading", {
            name: surface === "drawer" ? "Quick job details" : "Job details",
            exact: true
          })
        ).toBeVisible()

        checks.push({
          surface,
          action,
          cancel,
          focusRestored: true,
          selectionRetained: true
        })
      }

      assert.equal(requests.length, before, "cancelling confirmation must not submit")
      await trigger.click()
      const reason = page.getByLabel("Reason (synthetic context only)")
      await reason.click()
      await reason.fill("Repair synthetic behavior")
      const repairing = action === "redrive" || action === "corrected-redrive"

      const submit = page.getByRole("button", {
        name: repairing ? "Submit repair" : "Record resolution",
        exact: true
      })

      if (repairing) {
        await expect(submit).toBeDisabled()
        await page.getByLabel("Investigation", { exact: true }).selectOption("KnownFailure")
        await page.getByLabel("I confirm possible duplicate effects").check()
      }

      if (action === "corrected-redrive") {
        await page.getByRole("button", { name: "JSON", exact: true }).click()
        const editor = page.getByLabel("Validated synthetic replacement JSON")
        const payload = JSON.parse(await editor.inputValue())
        await editor.click()
        await editor.fill(JSON.stringify({ ...payload, behavior: "success" }))
        await expect(page.getByText("Changed: /behavior", { exact: true })).toBeVisible()
      }

      await expect(submit).toBeEnabled()
      const commandPath = repairing ? "/api/jobs/repair" : "/api/jobs/resolution"

      const accepted = page.waitForResponse(
        (response) =>
          new URL(response.url()).pathname === commandPath && response.request().method() === "POST"
      )

      await submit.click()

      const receiptButton = page.getByRole("button", {
        name: repairing ? "Check repair receipt" : "Check exact resolution receipt",
        exact: true
      })

      const acknowledgementLost = await accepted
      assert.equal(acknowledgementLost.status(), 202)
      await expect(receiptButton).toBeEnabled()
      assert.equal(requests.length, before + 1)
      const sent = requests[before]
      assert(sent)
      assert.equal(sent.path, commandPath)
      assert.equal(sent.command.action, action)
      assert.equal(sent.command.reason, "Repair synthetic behavior")
      assert.deepEqual(sent.command.sandbox, sandbox.ref)
      assert(typeof sent.command.requestId === "string")
      assert.match(sent.command.requestId, /^[0-9a-f-]{36}$/u)

      assert.deepEqual(await acknowledgementLost.json(), {
        _tag: "OutcomeUnknown",
        sandbox: sandbox.ref,
        requestId: sent.command.requestId
      })

      assert.equal(sent.command.expectedResolutionVersion, problem.version)

      if ("jobId" in sent.command) {
        assert.equal(sent.command.confirmDuplicateEffects, true)
        assert.deepEqual(sent.command.investigation, { _tag: "KnownFailure" })
        assert.equal(sent.command.expectedState, job.state)
        assert.equal(sent.command.expectedLifecycleVersion, job.lifecycleVersion)
        assert.equal(sent.command.jobId, job.jobId)
      } else {
        assert.equal(sent.command.rootJobId, problem.rootJobId)
      }

      if (sent.command.action === "corrected-redrive") {
        assert.deepEqual(sent.command.payload, {
          ...detail.payload.encoded,
          behavior: "success"
        })
      }

      const status = page.getByRole("region", { name: "Command status", exact: true })
      await expect(status).toContainText(sent.command.requestId)
      await expect(status).toContainText(repairing ? job.jobId : problem.rootJobId)

      if (returnToList) {
        await page
          .getByRole("button", {
            name: surface === "drawer" ? "Close job details" : "Back to jobs",
            exact: true
          })
          .click()

        await expect(page.getByRole("button", { name: "Create jobs" })).toHaveAttribute(
          "aria-expanded",
          "false"
        )

        await expect(status).toContainText("Outcome unknown")
        await expect(status).toContainText(sent.command.requestId)
        await expect(status).toContainText(job.jobId)
        await status.getByRole("button", { name: "Check exact request receipt", exact: true }).click()
      } else {
        await receiptButton.click()
      }

      await expect(status).toContainText(
        repairing
          ? `Redrive acknowledged for ${job.jobId}. New job: review-successor. Handler success is not confirmed.`
          : `Resolution recorded for ${problem.rootJobId}. The original execution state is unchanged.`
      )

      await expect(status.getByRole("button")).toHaveCount(0)
      const receipt = receipts.at(-1)
      assert(receipt)
      assert.equal(receipt.path, `${sent.path}/receipt`)

      assert.deepEqual(receipt.request, {
        sandbox: sandbox.ref,
        requestId: sent.command.requestId
      })

      assert.equal(receipt.result._tag, "Committed")
      assert.equal(requests.length, before + 1)
      assert.equal(requests.length, receipts.length)

      if (returnToList) {
        await page.getByRole("button", { name: job.jobId, exact: true }).click()
        await expect(page.getByRole("dialog", { name: "Quick job details" })).toBeVisible()
        await expect(status).toHaveCount(0)
      } else {
        await expect(
          page.getByRole("heading", {
            name: surface === "drawer" ? "Quick job details" : "Job details",
            exact: true
          })
        ).toBeVisible()
      }

      checks.push({
        surface,
        action,
        returnToList,
        ordinaryClicks: true,
        exactReceipt: true,
        acknowledged: true
      })
    }
  }

  assert.deepEqual(errors, [])

  writeFileSync(
    resolve(output, "result.json"),
    JSON.stringify(
      {
        scope: "production Client/CSS; synthetic HTTP; no PG",
        chromium: browser.version(),
        bundleSha256: createHash("sha256").update(script).digest("hex"),
        cssSha256: createHash("sha256").update(css).digest("hex"),
        checks,
        requests,
        receipts,
        errors
      },
      null,
      2
    ) + "\n"
  )

  console.log(
    JSON.stringify({
      result: "PASS",
      checks: checks.length,
      requests: requests.length,
      receipts: receipts.length
    })
  )
} finally {
  try {
    await browser?.close()
  } finally {
    server.closeAllConnections()
    await new Promise<void>((done, reject) => server.close((error) => (error ? reject(error) : done())))
  }

  assert.equal(server.listening, false)
  assert.equal(browser?.isConnected() ?? false, false)

  const absent = await new Promise((done) => {
    const socket = connect(port, "127.0.0.1")

    socket.once("error", (error) => {
      socket.destroy()
      done((error as NodeJS.ErrnoException).code === "ECONNREFUSED")
    })

    socket.once("connect", () => {
      socket.destroy()
      done(false)
    })
  })

  assert.equal(absent, true)

  writeFileSync(
    resolve(output, "cleanup.json"),
    JSON.stringify({
      port,
      serverListening: server.listening,
      browserConnected: browser?.isConnected() ?? false,
      portRefused: absent
    }) + "\n"
  )
}
