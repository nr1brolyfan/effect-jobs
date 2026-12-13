// Foreground tooling owns the collector PID, synthetic metric store and all children.
import assert from "node:assert/strict"
import { spawn, type ChildProcess } from "node:child_process"
import { once } from "node:events"
import * as fs from "node:fs"
import * as http from "node:http"
import { homedir } from "node:os"
import { resolve } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import * as Schema from "effect/Schema"

const service = resolve(
  process.env.MOTEL_PACKAGE ?? resolve(homedir(), ".bun/install/global/node_modules/@kitlangton/motel")
)

Schema.decodeSync(
  Schema.fromJsonString(
    Schema.Struct({ name: Schema.Literal("@kitlangton/motel"), version: Schema.Literal("0.2.0") })
  )
)(fs.readFileSync(resolve(service, "package.json"), "utf8"))

const baseDirectory = resolve(".toolchain/observability")
fs.mkdirSync(baseDirectory, { recursive: true })

const output = process.env.OBS_OUTPUT
  ? resolve(process.env.OBS_OUTPUT)
  : fs.mkdtempSync(resolve(baseDirectory, "export-"))

fs.mkdirSync(output, { recursive: true })
assert.equal(fs.readdirSync(output).length, 0, "Use a fresh collector directory")
console.log(`Telemetry evidence: ${output}`)

const listen = async (server: http.Server) => {
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const address = server.address()
  assert(address && typeof address !== "string")

  return address.port
}

const stop = async (server: http.Server) => {
  server.closeAllConnections()
  await new Promise<void>((ok, reject) => server.close((error) => (error ? reject(error) : ok())))
}

const reserved = http.createServer()
const port = await listen(reserved)
await stop(reserved)
const base = `http://127.0.0.1:${port}`
const metrics: unknown[] = []

const serve = async (request: http.IncomingMessage, response: http.ServerResponse) => {
  if (request.url === "/v1/metrics" && request.method === "POST") {
    const chunks: Buffer[] = []
    let size = 0

    for await (const chunk of request) {
      assert(Buffer.isBuffer(chunk))
      size += chunk.length
      assert(size <= 64 * 1024 && metrics.length < 128)
      chunks.push(chunk)
    }

    const metric: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"))
    assert(Schema.is(Schema.Struct({ resourceMetrics: Schema.Array(Schema.Unknown) }))(metric))
    metrics.push(metric)
    response.writeHead(200, { "content-type": "application/json" }).end("{}")
  } else if (request.url === "/query") {
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(metrics))
  } else {
    response.writeHead(404).end()
  }
}

const metricServer = http.createServer((request, response) => {
  serve(request, response).catch((error) => response.destroy(error))
})

const log = fs.openSync(resolve(output, "motel.log"), "wx")

const child = spawn("bun", [resolve(service, "src/server.ts")], {
  cwd: output,
  env: {
    PATH: process.env.PATH,
    HOME: output,
    MOTEL_OTEL_BASE_URL: base,
    MOTEL_OTEL_PORT: String(port),
    MOTEL_OTEL_DB_PATH: resolve(output, "telemetry.sqlite"),
    MOTEL_OTEL_ENABLED: "false"
  },
  stdio: ["ignore", log, log]
})

fs.closeSync(log)
type Exit = { code: number | null; signal: NodeJS.Signals | null; error?: string }

const completion = (proc: ChildProcess) =>
  new Promise<Exit>((ok) => {
    proc.once("error", (error) => ok({ code: null, signal: null, error: error.message }))
    proc.once("exit", (code, signal) => ok({ code, signal }))
  })

const closed = completion(child)

const Health = Schema.Struct({
  ok: Schema.Literal(true),
  service: Schema.Literal("motel-local-server"),
  pid: Schema.Int,
  workdir: Schema.String,
  databasePath: Schema.String
})

const Captures = Schema.Struct({ captures: Schema.Array(Schema.Unknown) })
const Cases = Schema.Struct({ cases: Schema.Array(Schema.Struct({ status: Schema.Literal("PASS") })) })

const receipt: Record<string, unknown> = {
  pid: child.pid,
  base,
  startedAt: new Date().toISOString(),
  status: "FAIL"
}

const json = async (url: string): Promise<unknown> => {
  const response = await fetch(url, { signal: AbortSignal.timeout(2000) })
  assert.ok(response.ok)

  return response.json()
}

let active: ChildProcess | undefined
let interrupted = false

const interrupt = () => {
  interrupted = true
  active?.kill("SIGTERM")
  child.kill("SIGTERM")
}

process.once("SIGINT", interrupt)
process.once("SIGTERM", interrupt)

try {
  const metricBase = `http://127.0.0.1:${await listen(metricServer)}`
  let health: unknown

  for (let count = 0; count < 30; count++) {
    assert(
      !interrupted && child.pid && child.exitCode === null && child.signalCode === null,
      "Collector failed to start"
    )

    try {
      health = await json(`${base}/api/health`)
      break
    } catch {
      await delay(100)
    }
  }

  assert(Schema.is(Health)(health), "owned collector readiness")
  assert.equal(health.pid, child.pid)
  assert.equal(health.workdir, output)
  assert.equal(health.databasePath, resolve(output, "telemetry.sqlite"))
  receipt.health = health

  for (const runtime of process.env.OBS_SOURCE ? ["bun"] : ["node", "bun"]) {
    const run = async (name: "Consumer" | "Sustained"): Promise<unknown> => {
      assert(!interrupted)
      const target = resolve(output, `${runtime}${name === "Consumer" ? "" : "-sustained"}.json`)
      assert(!fs.existsSync(target))

      const execution = spawn(runtime, [resolve(import.meta.dirname, `${name}.ts`)], {
        env: { ...process.env, OBS_COLLECTOR_URL: base, OBS_METRIC_URL: metricBase, OBS_RECEIPT: target },
        stdio: "inherit",
        timeout: 20_000,
        killSignal: "SIGKILL"
      })

      active = execution
      const result = await completion(execution)
      active = undefined
      assert.equal(result.code, 0, `${runtime} ${name}: ${result.error ?? result.signal}`)

      return JSON.parse(fs.readFileSync(target, "utf8"))
    }

    const consumer = await run("Consumer")
    assert(Schema.is(Captures)(consumer) && consumer.captures.length >= 3)
    const sustained = await run("Sustained")
    assert(Schema.is(Cases)(sustained) && sustained.cases.length === 2)
  }

  const spans = await json(`${base}/api/spans/search?service=jobs-synthetic`)
  const logs = await json(`${base}/api/logs/search?service=jobs-synthetic&attr.debug.session=observability`)
  const storedMetrics = await json(`${metricBase}/query`)

  fs.writeFileSync(
    resolve(output, "queried.json"),
    JSON.stringify({ spans, logs, metrics: storedMetrics }, null, 2)
  )

  const spanText = JSON.stringify(spans)
  assert.ok(spanText.includes("sql.transaction") && spanText.includes("application.positive"))
  assert.ok(JSON.stringify(logs).includes("synthetic query control"))
  assert.ok(JSON.stringify(storedMetrics).includes("effect_jobs_operation_total"))

  assert.ok(
    !JSON.stringify({ spans, logs, metrics: storedMetrics }).includes("SYNTHETIC_NATIVE_CONTROL_CANARY")
  )

  receipt.storedQuery = "PASS"
} finally {
  const requested = child.kill("SIGTERM")
  const timer = setTimeout(() => child.kill("SIGKILL"), 2000)

  try {
    receipt.cleanup = await closed

    if (metricServer.listening) {
      await stop(metricServer)
    }

    if (receipt.storedQuery === "PASS") {
      assert(requested && !interrupted, "Collector terminated before cleanup")
      receipt.status = "PASS"
    }
  } finally {
    clearTimeout(timer)
    process.removeListener("SIGINT", interrupt)
    process.removeListener("SIGTERM", interrupt)
    receipt.finishedAt = new Date().toISOString()
    fs.writeFileSync(resolve(output, "receipt.json"), JSON.stringify(receipt, null, 2))
  }
}
