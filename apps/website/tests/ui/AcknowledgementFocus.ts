import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { readFileSync, writeFileSync, mkdirSync } from "node:fs"
import { createServer } from "node:http"
import { createRequire } from "node:module"
import { resolve, dirname } from "node:path"
import { JobDetail } from "@effect-jobs/playground-contracts/Jobs"
import { Ack } from "@effect-jobs/playground-contracts/LiveProtocol"
import { Schema } from "effect"
import { WebSocketServer, WebSocket } from "ws"

declare global {
  interface Window {
    consumedLateVersions: Set<number>
    focusedExpiredHeading?: boolean
  }
}
const root = resolve(import.meta.dirname, "../../../..")
const require = createRequire(resolve("apps/playground-worker/package.json"))
const { chromium, expect } = require("@playwright/test") as typeof import("@playwright/test")

for (const path of [
  process.env.FOCUS_RESULT ?? ".toolchain/focus-gates/focus-result.json",
  process.env.FOCUS_ATTEMPT ?? ".toolchain/focus-gates/focus-attempt.json",
  process.env.FOCUS_CLEANUP ?? ".toolchain/focus-gates/focus-cleanup.json"
]) {
  mkdirSync(dirname(resolve(path)), { recursive: true })
}

const script = readFileSync(root + "/apps/playground/dist/Client.js")
const css = readFileSync(root + "/apps/playground/dist/Jobs.css")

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
  rootJobId: job.jobId,
  state: "Open",
  version: 0,
  updatedAt: job.updatedAt,
  activeSuccessorJobId: null,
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
  lineage: null,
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

// HTTP response gates exercise the production route/registry without sleeps or a fixture focus effect.
const requests: Array<{ path: string; method: string | undefined }> = [],
  errors: string[] = [],
  observations = []

let waiting: Array<{ res: import("node:http").ServerResponse; jobId: string | null }> = [],
  responseVersion = 0

const server = createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://localhost")
  const path = url.pathname
  requests.push({ path, method: req.method })

  if (path === "/Client.js" || path === "/Jobs.css") {
    res.setHeader("Content-Type", path.endsWith(".js") ? "text/javascript" : "text/css")
    res.end(path.endsWith(".js") ? script : css)

    return
  }

  if (path === "/jobs" || path.startsWith("/jobs/")) {
    res.setHeader("Content-Type", "text/html")

    res.end(
      '<!doctype html><html lang="en"><head><link rel="stylesheet" href="/Jobs.css"></head><body><main id="jobs"></main><script type="module" src="/Client.js"></script></body></html>'
    )

    return
  }

  res.setHeader("Content-Type", "application/json")

  if (path === "/api/sandbox" || path === "/api/sandbox/issue") {
    res.end(JSON.stringify(sandbox))
  } else if (path === "/api/jobs") {
    res.end(JSON.stringify(pageData))
  } else if (path === "/api/jobs/detail") {
    waiting.push({ res, jobId: url.searchParams.get("jobId") })
  } else {
    res.statusCode = 404
    res.end('{"code":"not-found"}')
  }
})

const signals = new WebSocketServer({ server })
const decodeAck = Schema.decodeSync(Schema.fromJsonString(Ack), { onExcessProperty: "error" })
let signalSequence = 0
let readyAcknowledged = false

const signal = (socket: WebSocket, kind: "ready" | "invalidate") => {
  socket.send(
    JSON.stringify({
      kind,
      sandbox: sandbox.ref,
      reason: "jobs-changed",
      sequence: ++signalSequence
    })
  )
}

signals.on("connection", (socket) => {
  const readySequence = signalSequence + 1

  socket.once("message", (data, binary) => {
    readyAcknowledged =
      !binary && Buffer.isBuffer(data) && decodeAck(data.toString()).sequence === readySequence
  })

  signal(socket, "ready")
})

const release = (jobId = job.jobId, failure?: string, late = false) => {
  const matching = waiting.filter((item) => item.jobId === jobId)
  assert(matching.length > 0, "delayed detail request reached transport")
  waiting = waiting.filter((item) => item.jobId !== jobId)

  return matching.map((item) => {
    const { res } = item
    const version = ++responseVersion

    if (late) {
      res.setHeader("X-Late-Detail", String(version))
    }

    if (failure) {
      res.statusCode = 404
      res.end(JSON.stringify({ code: failure }))
    } else {
      res.end(
        JSON.stringify({
          ...detail,
          job: { ...job, jobId, lifecycleVersion: version },
          problem: { ...problem, rootJobId: jobId },
          related: {
            items: [
              {
                jobId: "review-related",
                state: "Dead",
                kind: null,
                sourceAvailable: true
              }
            ],
            nextCursor: null
          }
        })
      )
    }

    return version
  })
}

const received = async (
  page: import("@playwright/test").Page,
  action: () => Promise<unknown>,
  jobId = job.jobId
) => {
  const request = page.waitForRequest(
    (req) =>
      new URL(req.url()).pathname === "/api/jobs/detail" &&
      new URL(req.url()).searchParams.get("jobId") === jobId
  )

  await action()
  const pending = await request
  assert.equal(pending.method(), "GET")

  assert.deepEqual(Object.fromEntries(new URL(pending.url()).searchParams), {
    ...sandbox.ref,
    generation: String(sandbox.ref.generation),
    jobId
  })

  // A request event precedes server receipt; this RPC response confirms the server has the gated request.
  await expect.poll(() => waiting.some((item) => item.jobId === jobId)).toBe(true)

  return pending
}

const settledDetail = async (request: import("@playwright/test").Request, versions: readonly number[]) => {
  const response = await request.response()
  assert(response && response.ok(), "the gated detail request must receive HTTP 200")
  assert.equal(await response.finished(), null)
  const body = Schema.decodeUnknownSync(JobDetail, { onExcessProperty: "error" })(await response.json())
  assert.deepEqual(body.sandbox, sandbox.ref)
  assert.equal(body.job.jobId, new URL(request.url()).searchParams.get("jobId"))
  assert(versions.includes(body.job.lifecycleVersion))

  return body.job.lifecycleVersion
}

const focused = (page: import("@playwright/test").Page) =>
  page.evaluate(() => document.activeElement?.hasAttribute("data-job-details-heading") ?? false)

const heading = (page: import("@playwright/test").Page) => page.locator("[data-job-details-heading]")
await new Promise<void>((done) => server.listen(0, "127.0.0.1", done))
const origin = `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}`
let browser: import("@playwright/test").Browser | undefined

try {
  browser = await chromium.launch({
    headless: true,
    ...(process.env.UI_CHROMIUM_PATH === undefined ? {} : { executablePath: process.env.UI_CHROMIUM_PATH })
  })

  const page = await browser.newPage()
  page.setDefaultTimeout(5000)
  page.on("pageerror", (e) => errors.push(e.message))
  await page.goto(origin + "/jobs")
  await expect(page.locator('.connection-status[data-connection="connected"]')).toBeVisible()

  // Admission and initial reads can coalesce. Verify the actual ready handshake.
  await expect.poll(() => readyAcknowledged).toBe(true)
  await expect(page.getByRole("button", { name: job.jobId, exact: true })).toBeVisible()
  await received(page, () => page.getByRole("button", { name: job.jobId, exact: true }).click())
  release()
  await expect(page.getByRole("heading", { name: "Quick job details", exact: true })).toBeVisible()
  await page.keyboard.press("Escape")
  await expect(page.getByRole("dialog")).toHaveCount(0)
  await expect(page.getByRole("button", { name: job.jobId, exact: true })).toBeFocused()
  observations.push({ scenario: "drawer Escape restores selected row", pass: true })
  await received(page, () => page.getByRole("button", { name: job.jobId, exact: true }).click())
  release()
  await expect(page.getByRole("button", { name: "Open full details", exact: true })).toBeVisible()
  await received(page, () => page.getByRole("button", { name: "Open full details", exact: true }).click())
  await expect(heading(page)).toHaveCount(0)
  release()
  await expect(heading(page)).toBeFocused()

  observations.push({
    scenario: "delayed Open full",
    headingFocused: await focused(page)
  })

  const back = page.getByRole("button", { name: "Back to jobs", exact: true })
  await back.focus()

  const update = await received(page, async () => {
    assert.equal(signals.clients.size, 1)

    for (const socket of signals.clients) {
      signal(socket, "invalidate")
    }
  })

  await settledDetail(update, release())
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))))
  await expect(back).toBeFocused()

  observations.push({
    scenario: "same identity refresh preserves chosen button",
    pass: true
  })

  await received(
    page,
    () => page.getByRole("button", { name: "Open related job review-related", exact: true }).click(),
    "review-related"
  )

  await expect(heading(page)).toHaveCount(0)
  release("review-related")
  await expect(heading(page)).toBeFocused()
  await expect(page.getByLabel("Job metadata")).toContainText("review-related")

  observations.push({
    scenario: "related route/job change focuses current heading",
    pass: true
  })

  await page.getByRole("button", { name: "Back to jobs", exact: true }).click()
  await expect(page.getByRole("button", { name: job.jobId, exact: true })).toBeFocused()
  observations.push({ scenario: "full Back restores list row", pass: true })
  await page.close()
  const direct = await browser.newPage()
  direct.setDefaultTimeout(5000)
  await received(direct, () => direct.goto(origin + "/jobs/" + job.jobId + "?generation=1"))
  await expect(heading(direct)).toHaveCount(0)
  release()
  await expect(heading(direct)).toBeFocused()

  observations.push({
    scenario: "delayed direct link",
    headingFocused: await focused(direct)
  })

  await direct.getByRole("button", { name: "Back to jobs", exact: true }).focus()

  await received(
    direct,
    () =>
      direct.evaluate(() => {
        history.pushState(null, "", "/jobs/review-missing?generation=1")
        dispatchEvent(new PopStateEvent("popstate"))
      }),
    "review-missing"
  )

  release("review-missing", "not-found")
  await expect(heading(direct)).toHaveCount(0)
  await expect(direct.getByRole("status")).toContainText("not-found")

  observations.push({
    scenario: "missing new identity removes old heading",
    headingFocused: await focused(direct)
  })

  await direct.close()
  const stale = await browser.newPage()
  await stale.goto(origin + "/jobs/" + job.jobId + "?generation=2")
  await expect(stale.getByRole("status")).toContainText("Stale generation")
  await expect(heading(stale)).toHaveCount(0)

  observations.push({
    scenario: "stale generation never mounts heading",
    headingFocused: await focused(stale)
  })

  await stale.close()
  const expired = await browser.newPage()
  expired.setDefaultTimeout(5000)
  const clockStart = Date.now()
  await expired.clock.install({ time: clockStart })
  await expired.clock.pauseAt(clockStart + 1000)

  await expired.addInitScript(() => {
    window.consumedLateVersions = new Set()

    document.addEventListener("focusin", (event) => {
      if (event.target instanceof HTMLElement && event.target.hasAttribute("data-job-details-heading")) {
        window.focusedExpiredHeading = true
      }
    })

    const json: Response["json"] = Reflect.get(Response.prototype, "json")

    Response.prototype.json = async function (this: Response) {
      const body: unknown = await json.call(this)
      const version = this.headers.get("X-Late-Detail")

      if (version !== null) {
        window.consumedLateVersions.add(Number(version))
      }

      return body
    }
  })

  sandbox.expiresAt = clockStart + 5000

  const expiredRead = await received(expired, () =>
    expired.goto(origin + "/jobs/" + job.jobId + "?generation=1")
  )

  await expect(expired.getByRole("status")).toContainText("Loading job details")
  await expired.clock.fastForward(4000)
  await expect(expired.getByRole("status")).toContainText("Stale generation")
  await expired.clock.resume()
  const expiryVersion = await settledDetail(expiredRead, release(job.jobId, undefined, true))
  await expired.waitForFunction((version) => window.consumedLateVersions.has(version), expiryVersion)

  await expired.evaluate(
    () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))
  )

  await expect(heading(expired)).toHaveCount(0)
  await expect(expired.getByRole("status")).toContainText("Stale generation")
  assert.equal(await focused(expired), false)
  assert.equal(await expired.evaluate(() => window.focusedExpiredHeading === true), false)

  observations.push({
    scenario: "expiry before delayed response never focuses old heading",
    headingFocused: false,
    lateLifecycleVersion: expiryVersion
  })

  await expired.close()
  sandbox.expiresAt = Date.now() + 120000
  const raced = await browser.newPage()
  raced.setDefaultTimeout(5000)
  const staleRead = await received(raced, () => raced.goto(origin + "/jobs/" + job.jobId + "?generation=1"))

  await received(
    raced,
    () =>
      raced.evaluate(() => {
        history.pushState(null, "", "/jobs/review-related?generation=1")
        dispatchEvent(new PopStateEvent("popstate"))
      }),
    "review-related"
  )

  release("review-related")
  await expect(heading(raced)).toBeFocused()
  const chosen = raced.getByRole("button", { name: "Back to jobs", exact: true })
  await chosen.focus()
  await settledDetail(staleRead, release())
  await raced.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))))
  await expect(chosen).toBeFocused()
  await expect(raced.getByLabel("Job metadata")).toContainText("review-related")

  observations.push({
    scenario: "late old response cannot overwrite current identity or steal focus",
    pass: true
  })

  await raced.evaluate(() => {
    history.pushState(null, "", "/jobs/review-related?generation=2")
    dispatchEvent(new PopStateEvent("popstate"))
  })

  await expect(heading(raced)).toHaveCount(0)
  await expect(raced.getByRole("status")).toContainText("Stale generation")

  observations.push({
    scenario: "current heading revoked by stale route",
    headingFocused: await focused(raced)
  })

  await raced.close()
  assert.deepEqual(errors, [])
} finally {
  const pending = waiting.map((item) => item.jobId)
  const openSockets = [...signals.clients]

  try {
    for (const { res } of waiting) {
      res.end("{}")
    }

    for (const socket of openSockets) {
      socket.terminate()
    }

    await browser?.close()
  } finally {
    server.closeAllConnections()

    await Promise.all([
      new Promise<void>((done, reject) => signals.close((error) => (error ? reject(error) : done()))),
      new Promise<void>((done, reject) => server.close((error) => (error ? reject(error) : done())))
    ])
  }

  assert(!server.listening && !browser?.isConnected())
  assert(openSockets.every((socket) => socket.readyState === WebSocket.CLOSED))
  assert(waiting.every((item) => item.res.writableEnded))

  writeFileSync(
    process.env.FOCUS_CLEANUP ?? ".toolchain/focus-gates/focus-cleanup.json",
    JSON.stringify({
      serverListening: server.listening,
      socketsClosed: openSockets.every((socket) => socket.readyState === WebSocket.CLOSED),
      browserClosed: !browser?.isConnected(),
      pendingResponsesEnded: waiting.every((item) => item.res.writableEnded)
    }) + "\n"
  )

  writeFileSync(
    process.env.FOCUS_ATTEMPT ?? ".toolchain/focus-gates/focus-attempt.json",
    JSON.stringify({ observations, requests, pending, errors }, null, 2) + "\n"
  )
}

assert(browser)

writeFileSync(
  process.env.FOCUS_RESULT ?? ".toolchain/focus-gates/focus-result.json",
  JSON.stringify(
    {
      scope: "production Dashboard/Runtime/Client/CSS; gated synthetic HTTP; no PG",
      bundleSha256: createHash("sha256").update(script).digest("hex"),
      cssSha256: createHash("sha256").update(css).digest("hex"),
      chromium: browser.version(),
      observations,
      requests,
      errors
    },
    null,
    2
  ) + "\n"
)

console.log(JSON.stringify(observations))
