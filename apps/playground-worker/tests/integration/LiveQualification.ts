import assert from "node:assert/strict"
import { writeFileSync } from "node:fs"
import { setTimeout as delay } from "node:timers/promises"
import * as Cookies from "@effect-jobs/playground-contracts/Cookies"
import { Signal, sameSandbox } from "@effect-jobs/playground-contracts/LiveProtocol"
import { SandboxView } from "@effect-jobs/playground-contracts/Sandbox"
import { ScenarioResult, type ScenarioCommand } from "@effect-jobs/playground-contracts/Scenarios"
import { chromium, expect, type Browser, type WebSocket as BrowserSocket } from "@playwright/test"
import { Option, Schema } from "effect"
import { Pool } from "pg"
import { readQualificationConfiguration } from "./Configuration.ts"
import { createLocal } from "./Local.ts"

declare global {
  interface Window {
    __taskSockets: WebSocket[]
    __liveProbe: { socket: WebSocket; ready?: string; closed?: number }
  }
}

const directory = process.env.D6_RESOURCE_DIRECTORY
assert(directory)
const { migrations }: typeof import("./SchemaEntry.js") = await import(`${directory}/Migrations.mjs`)
const cfg = readQualificationConfiguration()
const pool = new Pool({ ...cfg, connectionTimeoutMillis: 2000, statement_timeout: 5000 })

const report: {
  checks: string[]
  hosted: "NotTested"
  success: boolean
  failureClass?: string
  failureSite?: string
  stage: string
  servicesClosed?: boolean
} = { checks: [], hosted: "NotTested", success: false, stage: "prepare" }

let host: Awaited<ReturnType<typeof createLocal>> | undefined
let browser: Browser | undefined
const decodeSignal = Schema.decodeSync(Schema.fromJsonString(Signal))
const parseSignal = Schema.decodeOption(Schema.fromJsonString(Signal))
const decodeResult = Schema.decodeUnknownSync(ScenarioResult)

const until = async (test: () => boolean | Promise<boolean>, label: string, ms = 20000) => {
  report.stage = label
  const end = Date.now() + ms

  while (!(await test())) {
    assert(Date.now() < end, label)
    await delay(100)
  }
}

try {
  await pool.query(`CREATE SCHEMA "${cfg.schema}"`)

  for (const m of migrations(cfg.schema)) {
    await pool.query(m.sql)
  }

  const local = await createLocal(cfg, { https: false, localPrivate: true })
  host = local
  const dispatch = (path: string, init: RequestInit = {}) => local.mf.dispatchFetch(local.origin + path, init)

  assert.equal(
    (
      await dispatch("/api/sandbox/issue", {
        method: "POST",
        headers: { Origin: "https://foreign.invalid" }
      })
    ).status,
    400
  )

  const issued = await dispatch("/api/sandbox/issue", {
    method: "POST",
    headers: { Origin: local.origin, "Content-Type": "application/json" }
  })

  assert.equal(issued.status, 200)
  const view = Schema.decodeUnknownSync(SandboxView)(await issued.json())

  const cookies = issued.headers.getSetCookie().map((value) => {
    const pair = value.split(";")[0]!
    const index = pair.indexOf("=")
    assert(index > 0)

    return { name: pair.slice(0, index), value: pair.slice(index + 1), url: local.origin }
  })

  const cookie = cookies.map((pair) => `${pair.name}=${pair.value}`).join("; ")
  const names = Cookies.names(local.origin, true)
  const token = cookies.find((pair) => pair.name === names.csrf)?.value
  assert(token)

  const post = async (body: ScenarioCommand) => {
    const response = await dispatch("/api/scenarios", {
      method: "POST",
      headers: {
        Origin: local.origin,
        Cookie: cookie,
        "X-Playground-CSRF": token,
        "Content-Type": "application/json"
      },
      body: JSON.stringify(body)
    })

    assert.equal(response.status, 200)
    const result = decodeResult(await response.json())
    assert.equal(result._tag, "Committed")
    assert.deepEqual(result.sandbox, view.ref)
    assert.equal(result.requestId, body.requestId)

    return result
  }

  const command: ScenarioCommand = {
    sandbox: view.ref,
    requestId: "focused-dedup",
    scenario: "deduplication",
    count: 2
  }

  const produced = await post(command)
  assert.equal(produced.jobIds.length, 2)
  assert.deepEqual(await post(command), produced)

  report.checks.push(
    "real HTTP origin admission; sequential transactional scenario dedup and exact receipt replay"
  )

  browser = await chromium.launch({ headless: true })
  const context = await browser.newContext()

  await context.addCookies(cookies)

  await context.addInitScript(() => {
    const Original = window.WebSocket
    window.__taskSockets = []

    window.WebSocket = class extends Original {
      constructor(...args: ConstructorParameters<typeof WebSocket>) {
        super(...args)
        window.__taskSockets.push(this)
      }
    }
  })

  const page = await context.newPage()

  const ready = new Set<BrowserSocket>()
  let invalid = 0
  let changed = 0

  page.on("websocket", (ws) => {
    if (new URL(ws.url()).pathname !== "/api/changes") {
      return
    }

    ws.on("framereceived", (frame) => {
      const parsed = parseSignal(String(frame.payload))

      if (Option.isNone(parsed) || !sameSandbox(parsed.value.sandbox, view.ref)) {
        invalid++

        return
      }

      if (parsed.value.kind === "ready") {
        ready.add(ws)
      } else if (parsed.value.reason === "jobs-changed") {
        changed++
      }
    })
  })

  await page.goto(local.origin + "/jobs")
  await until(() => ready.size > 0, "browser live ready")
  await expect(page.getByRole("table", { name: "Background jobs" })).toBeVisible()

  const before = changed

  await post({
    ...command,
    requestId: "focused-change",
    scenario: "success"
  })

  await until(() => changed > before, "browser post-commit invalidation")

  const connections = ready.size

  await page.evaluate(() =>
    window.__taskSockets.forEach((socket) => socket.close(1000, "task reconnection probe"))
  )

  await until(() => ready.size > connections, "browser reconnect ready")
  await context.close()
  assert.equal(invalid, 0)

  report.checks.push(
    "Chromium actual jobs UI; authorized WebSocket ready, post-commit invalidation and controlled socket-close reconnect"
  )

  report.stage = "open same-origin socket probe"
  const liveContext = await browser.newContext()

  await liveContext.addCookies(cookies)

  const livePage = await liveContext.newPage()
  // Use a real same-origin resource without starting another dashboard listener.
  const resource = await livePage.goto(local.origin + "/Jobs.css")
  assert.equal(resource?.status(), 200)

  const socket = async () => {
    report.stage = "open raw WebSocket"

    await livePage.evaluate(() => {
      const socket = new WebSocket(location.origin.replace("http", "ws") + "/api/changes")
      const probe: Window["__liveProbe"] = { socket }
      window.__liveProbe = probe

      socket.addEventListener(
        "message",
        (event) => {
          probe.ready = event.data
        },
        { once: true }
      )

      socket.addEventListener("close", (event) => {
        probe.closed = event.code
      })
    })

    await until(() => livePage.evaluate(() => !!window.__liveProbe.ready), "socket ready")
    const frame = await livePage.evaluate(() => window.__liveProbe.ready)
    assert(frame)
    const signal = decodeSignal(frame)
    assert.equal(signal.kind, "ready")
    assert.deepEqual(signal.sandbox, view.ref)

    return signal
  }

  const closed = () => livePage.evaluate(() => window.__liveProbe.closed)
  await socket()

  await until(async () => (await closed()) !== undefined, "slow viewer closed", 18000)

  assert.equal(await closed(), 4008)

  report.checks.push(
    "actual Chromium/workerd transport closes unacknowledged ready with 4008 inside original 18s bound"
  )

  const acknowledged = await socket()

  await livePage.evaluate((sequence) => {
    const ws = window.__liveProbe.socket
    const ack = (sequence: number) => ws.send(JSON.stringify({ kind: "ack", sequence }))
    ws.addEventListener("message", (event) => ack(JSON.parse(event.data).sequence))
    ack(sequence)
  }, acknowledged.sequence)

  await pool.query(
    `UPDATE "${cfg.schema}".sandboxes SET expires_at=floor(extract(epoch FROM clock_timestamp())*1000)::bigint-1 WHERE sandbox_id=$1`,
    [view.ref.sandboxId]
  )

  await until(async () => (await closed()) !== undefined, "expired authority closes socket", 12000)

  assert.equal(await closed(), 4003)

  report.checks.push(
    "actual Chromium/workerd alarm rechecks PostgreSQL authority and closes expired sandbox with 4003 inside original12s bound"
  )

  await liveContext.close()
  report.success = true
} catch (e) {
  report.failureClass = e instanceof Error ? e.name : "Unknown"
  const site = e instanceof Error && e.stack?.match(/LiveQualification\.ts:\d+:\d+/)

  if (site) {
    report.failureSite = site[0]
  }

  process.exitCode = 1
} finally {
  try {
    await browser?.close()
  } finally {
    try {
      await host?.mf.dispose()
    } finally {
      await pool.end()
    }
  }

  report.servicesClosed = true
  writeFileSync(`${directory}/focused-receipt.json`, JSON.stringify(report, null, 2))
  console.log(JSON.stringify(report))
}
