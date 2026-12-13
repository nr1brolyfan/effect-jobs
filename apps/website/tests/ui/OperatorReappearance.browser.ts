import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { createServer } from "node:http"
import { createRequire } from "node:module"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import type { JobState } from "effect-jobs/JobLifecycle"
import { WebSocketServer, type WebSocket } from "ws"
import type { Runtime } from "../../../playground/src/features/jobs/Runtime.js"
interface ObservedFiber {
  type: unknown
  alternate?: ObservedFiber | null
  memoizedProps?: {
    runtime?: Pick<Runtime, "reading">
    detail?: unknown
    now?: unknown
    blocked?: unknown
  }
  child: ObservedFiber | null
  sibling: ObservedFiber | null
}
declare global {
  interface Window {
    operatorInstance?: ObservedFiber | undefined
    initialOperatorInstance?: ObservedFiber | undefined
    __REACT_DEVTOOLS_GLOBAL_HOOK__: {
      supportsFiber: boolean
      inject: () => number
      onCommitFiberUnmount: () => void
      onCommitFiberRoot: (id: number, root: { current: ObservedFiber }) => void
    }
  }
}
// Browser FFI regression against the built production UI; controlled HTTP/WebSocket.
// By default exercise both surfaces; an explicit surface selects a single replay.

const repo = resolve(process.argv[2] ?? ".")
const selected = process.argv[3]
assert(selected === undefined || selected === "full" || selected === "drawer")

const Fixture = (await import(
  pathToFileURL(`${repo}/packages/playground-contracts/dist/Fixtures.js`).href
)) as typeof import("../../../../packages/playground-contracts/dist/Fixtures.js")

const require = createRequire(`${repo}/apps/playground-worker/package.json`)
const { chromium, expect } = require("@playwright/test") as typeof import("@playwright/test")

const sandbox = {
  ...Fixture.sandbox,
  expiresAt: Date.now() + 600000,
  capabilities: Object.fromEntries(Object.keys(Fixture.sandbox.capabilities).map((k) => [k, true]))
}

let state: typeof JobState.Type = "Pending",
  version = 1,
  detailReads = 0,
  mutations = 0

const observedAt = Date.now()

const detail = () => ({
  ...Fixture.detail,
  job: {
    ...Fixture.detail.job,
    state,
    completedAt: null,
    lifecycleVersion: version,
    availableAt: observedAt + 600000
  },
  lineage: {
    sourceJobId: "prior-root",
    originalSourceJobId: "prior-root",
    kind: "Redrive"
  },
  // A repair successor retains its chain-level unresolved problem across live updates.
  problem: {
    rootJobId: "prior-root",
    state: "InProgress",
    version: 1,
    updatedAt: observedAt,
    activeSuccessorJobId: Fixture.detail.job.jobId,
    outcomeKnowledge: "KnownFailure",
    resolution: null
  },
  eligibility: {
    redrive: { enabled: false, reason: "not-eligible" },
    correctedRedrive: { enabled: false, reason: "not-eligible" }
  }
})

const server = createServer((req, res) => {
  const path = new URL(req.url ?? "/", "http://localhost").pathname

  if (
    req.method === "POST" &&
    path.startsWith("/api/") &&
    path !== "/api/sandbox" &&
    path !== "/api/sandbox/issue"
  ) {
    mutations++
  }

  if (path === "/Client.js" || path === "/Jobs.css") {
    res.setHeader("Content-Type", path.endsWith(".js") ? "text/javascript" : "text/css")

    return res.end(readFileSync(`${repo}/apps/playground/dist${path}`))
  }

  if (path === "/jobs" || path.startsWith("/jobs/")) {
    res.setHeader("Content-Type", "text/html")

    return res.end(
      '<html><head><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/Jobs.css"></head><body><main id="jobs"></main><script type="module" src="/Client.js"></script></body></html>'
    )
  }

  res.setHeader("Content-Type", "application/json")

  if (path === "/api/sandbox" || path === "/api/sandbox/issue") {
    return res.end(JSON.stringify(sandbox))
  }

  if (path.endsWith("/jobs/detail")) {
    detailReads++

    return res.end(JSON.stringify(detail()))
  }

  if (path === "/api/jobs") {
    return res.end(
      JSON.stringify({
        ...Fixture.page,
        items: [detail().job],
        stats: { ...Fixture.page.stats, Completed: 0, [state]: 1 },
        attentionStats: { Open: 0, InProgress: 1, Resolved: 0, needsAttention: 1 }
      })
    )
  }

  res.statusCode = 404
  res.end('{"code":"not-found"}')
})

const signals = new WebSocketServer({ server })
let sequence = 1

const send = (socket: WebSocket, kind: string) => {
  socket.send(
    JSON.stringify({
      kind,
      sandbox: sandbox.ref,
      reason: "jobs-changed",
      sequence: sequence++
    })
  )
}

signals.on("connection", (socket) => {
  send(socket, "ready")
})

await new Promise<void>((done) => server.listen(0, "127.0.0.1", done))
let browser: import("@playwright/test").Browser | undefined

try {
  browser = await chromium.launch({ headless: true })

  for (const surface of selected === undefined ? ["full", "drawer"] : [selected]) {
    state = "Pending"
    version = 1
    detailReads = 0
    const page = await browser.newPage()
    await page.setViewportSize({ width: surface === "drawer" ? 390 : 1280, height: 1000 })
    const errors: string[] = []
    page.on("pageerror", (error) => errors.push(error.message))

    // Observe the actual React instance across null rendering, without product hooks.
    await page.addInitScript(() => {
      window.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
        supportsFiber: true,
        inject: () => 1,
        onCommitFiberUnmount() {},
        onCommitFiberRoot(_id, root) {
          const visit = (fiber: ObservedFiber | null) => {
            if (!fiber) {
              return
            }

            const props = fiber.memoizedProps

            if (
              typeof fiber.type === "function" &&
              props?.runtime &&
              props.detail &&
              typeof props.now === "number" &&
              typeof props.blocked === "boolean"
            ) {
              window.operatorInstance = fiber
            }

            visit(fiber.child)
            visit(fiber.sibling)
          }

          visit(root.current)
        }
      }
    })

    page.setDefaultTimeout(5000)
    await page.goto(`http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}/jobs`)

    try {
      await page.getByRole("button", { name: Fixture.detail.job.jobId, exact: true }).click()
    } catch (e) {
      console.log(await page.locator("body").innerText())
      throw e
    }

    if (surface === "full") {
      await page.getByRole("button", { name: "Open full details", exact: true }).click()
    }

    const cancel = page.getByRole("button", { name: "Cancel job", exact: true })
    await expect(cancel).toBeVisible()
    await cancel.click()
    await expect(page.getByRole("button", { name: "Confirm action", exact: true })).toBeVisible()

    await page.evaluate(() => {
      window.initialOperatorInstance = window.operatorInstance
    })

    assert.equal(await page.evaluate(() => Boolean(window.initialOperatorInstance)), true)

    const sameInstance = async () => {
      assert.equal(
        await page.evaluate(
          () =>
            window.operatorInstance === window.initialOperatorInstance ||
            window.operatorInstance!.alternate === window.initialOperatorInstance
        ),
        true,
        "OperatorControls must retain the same React instance"
      )
    }

    const refresh = async (next: typeof JobState.Type) => {
      await page.waitForFunction(() => window.operatorInstance?.memoizedProps?.runtime?.reading() === false)
      state = next
      version++

      const updated = page.waitForResponse((response) => {
        const url = new URL(response.url())

        return (
          url.pathname === "/api/jobs/detail" &&
          url.searchParams.get("jobId") === Fixture.detail.job.jobId &&
          url.searchParams.get("sandboxId") === sandbox.ref.sandboxId &&
          url.searchParams.get("generation") === String(sandbox.ref.generation)
        )
      })

      assert.equal(signals.clients.size, 1)

      for (const socket of signals.clients) {
        send(socket, "invalidate")
      }

      const response = await updated
      assert(response.ok())
      assert.equal(await response.finished(), null)
      assert.deepEqual(await response.json(), detail())
    }

    // The client can miss Active between reads. A later version may still
    // support cancellation, but it is not the version the operator reviewed.
    await refresh("RetryScheduled")
    await expect(page.locator("dialog[open]")).toHaveCount(0)
    await sameInstance()
    await cancel.click()
    await expect(page.locator("dialog[open]")).toHaveCount(1)
    await refresh("Active")
    await expect(cancel).toHaveCount(0)
    await expect(page.getByRole("button", { name: "Confirm action", exact: true })).toHaveCount(0)
    await sameInstance()
    await refresh("RetryScheduled")
    await expect(cancel).toBeVisible()
    await sameInstance()
    await expect(page.locator("dialog[open]")).toHaveCount(0)
    assert.equal(mutations, 0, "live transitions must not mutate")
    await cancel.click()
    await expect(page.locator("dialog[open]")).toHaveCount(1)
    await expect(page.getByRole("button", { name: "Confirm action", exact: true })).toBeVisible()
    assert.equal(mutations, 0, "fresh confirmation must not mutate before Confirm")
    await page.getByRole("button", { name: "Keep current job", exact: true }).click()
    await expect(page.locator("dialog[open]")).toHaveCount(0)
    await page.getByRole("button", { name: "Retry now", exact: true }).click()
    await expect(page.getByRole("button", { name: "Confirm action", exact: true })).toBeVisible()
    await expect(page.locator("dialog[open]")).toHaveCount(1)
    await refresh("RetryScheduled")
    await expect(page.locator("dialog[open]")).toHaveCount(0)
    await sameInstance()
    assert.equal(mutations, 0, "Retry now confirmation must not mutate before Confirm")
    assert.deepEqual(errors, [])

    console.log(
      JSON.stringify({
        surface,
        result: "PASS",
        transition: "Pending -> RetryScheduled -> Active -> RetryScheduled -> RetryScheduled",
        sameComponentInstance: true,
        noStaleOrAutomaticDialog: true,
        cancelConfirmationReopened: 1,
        retryNowConfirmationWorks: true,
        mutations,
        detailReads
      })
    )

    await page.close()
    await expect.poll(() => signals.clients.size).toBe(0)
  }
} finally {
  try {
    await browser?.close()
  } finally {
    for (const socket of signals.clients) {
      socket.terminate()
    }

    server.closeAllConnections()

    await Promise.all([
      new Promise<void>((done, reject) => signals.close((error) => (error ? reject(error) : done()))),
      new Promise<void>((done, reject) => server.close((error) => (error ? reject(error) : done())))
    ])
  }
}
