import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import { lstat, mkdir, rm } from "node:fs/promises"
import { join, resolve } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { promisify } from "node:util"
import { connect } from "./Cloudflare.ts"
import * as Evidence from "./Evidence.ts"

type Cloudflare = Awaited<ReturnType<typeof connect>>
type Inventory = Awaited<ReturnType<Cloudflare["inventory"]>>
interface Report {
  stage: string
  started: string
  status: "FAIL" | "CLEANED" | "PASS"
  phase?: string
  failure?: string
  cleanup?: "verified" | "unverified"
  cleanupFailure?: string
  versions?: { probe: string; docs: string }
  probe?: ReturnType<typeof Evidence.observability>
  docs?: ReturnType<typeof Evidence.observability>
  readiness?: Array<number | undefined>
  B3?: { types: ReturnType<typeof Evidence.bindings>; runtimeDigestMatched: true }
  B11?: NonNullable<ReturnType<typeof Evidence.alarmEvidence>> & { privateMarkersAbsent: true }
  B13?: {
    requests: Awaited<ReturnType<typeof Evidence.inspectDocs>>
    assetsOnly: true
    storedEvents: number
    applicationTelemetry: string
  }
}

const [action, recovery] = process.argv.slice(2)

const cleanupOnly =
  action === "--cleanup" &&
  process.argv.length === 4 &&
  recovery !== undefined &&
  /^ej-qa-[a-f0-9]{24}$/.test(recovery)

if (!cleanupOnly && (action !== "--run" || recovery !== undefined)) {
  console.error("Hosted qualification requires --run or --cleanup <owned stage>")
  process.exit(2)
}

assert.equal(process.version, "v24.15.0")
process.umask(0o077)
const root = resolve(import.meta.dirname, "../../../..")
const website = join(root, "apps/website")
const assets = join(website, "dist/hosting/client")
const stage = recovery ?? `ej-qa-${randomBytes(12).toString("hex")}`
const directory = join(import.meta.dirname, ".alchemy", stage)
const report: Report = { stage, started: new Date().toISOString(), status: "FAIL" }
const stop = new AbortController()
const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(600_000)])

for (const name of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(name, () => stop.abort())
}

const random = () => randomBytes(32).toString("hex")
const password = random()

const credentials = {
  PG_connectionString: `postgres://qa:${password}@invalid.invalid/qa`,
  ENCRYPTION_KEY: random(),
  FINGERPRINT_KEY: random(),
  CURSOR_KEY: random()
}

const token = random()
const secrets = [...Object.values(credentials), password, token]
const env = { PATH: process.env.PATH, HOME: process.env.HOME, DO_NOT_TRACK: "1" }
const run = promisify(execFile)

const alchemy = (command: "plan" | "deploy" | "destroy") =>
  run(
    process.execPath,
    [
      join(root, "node_modules/alchemy/bin/cli.js"),
      command,
      "--config",
      join(import.meta.dirname, "Stack.ts"),
      "--profile",
      "default",
      "--stage",
      stage,
      "--env-file",
      "/dev/null",
      "--no-input",
      command === "plan" ? "--detailed" : "--yes"
    ],
    {
      cwd: directory,
      env: {
        ...env,
        ...credentials,
        PROBE_TOKEN: token,
        SCHEMA: "qa",
        ORIGIN: "https://invalid.invalid",
        HOSTED_RUN: stage,
        HOSTED_ASSETS: assets
      },
      timeout: 180_000,
      killSignal: "SIGKILL",
      maxBuffer: 8_000_000
    }
  )

// Keep raw CLI output, URLs, credentials, assertion arguments and telemetry
// out of the report even when an upstream response changes shape.
const location = (error: unknown) =>
  error instanceof Error ? error.stack?.match(/(Run|Cloudflare|Evidence)\.ts:\d+/)?.[0] : undefined

const empty = (state: Inventory) => !state.docs && !state.probe && state.namespaces.length === 0

async function cleanup(cf: Cloudflare) {
  // Refuse to destroy if a live name no longer carries our ownership tags.
  await cf.inventory()
  await alchemy("destroy")

  for (let attempt = 0; attempt < 8; attempt++) {
    if (empty(await cf.inventory()) && (await cf.scripts()).length === 0) {
      await rm(directory, { recursive: true })
      report.cleanup = "verified"

      return
    }

    await delay(2000)
  }

  assert.fail("Residual resources")
}

async function qualify(cf: Cloudflare, origins: Awaited<ReturnType<Cloudflare["origins"]>>, from: number) {
  report.phase = "inventory"
  const state = await cf.inventory()
  assert.equal(state.namespaces.length, 1)
  assert.equal(state.namespaces[0]?.script, cf.probe)
  assert.equal(state.namespaces[0].class, "HostedFailure")
  const scripts = await cf.scripts()
  assert.equal(scripts.length, 2)
  const docs = scripts.find((script) => script.id === cf.docs)
  assert.equal(docs?.has_assets, true)
  assert.equal(docs.has_modules, false)
  assert.equal(scripts.find((script) => script.id === cf.probe)?.has_modules, true)
  const version = await cf.version(cf.probe)
  report.versions = { probe: version, docs: await cf.version(cf.docs) }
  report.phase = "observability"
  report.probe = Evidence.observability(state.probe)
  report.docs = Evidence.observability(state.docs)
  report.phase = "bindings"
  Evidence.noLeaks(state, secrets)
  Evidence.bindings(state.probe, ["PROBE_TOKEN"])
  const types = Evidence.bindings(state.probe, Object.keys(credentials))

  report.phase = "workers.dev"

  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted()

    const docsReady = await fetch(origins.docs, {
      method: "HEAD",
      redirect: "manual",
      signal: AbortSignal.timeout(5000)
    }).catch(() => undefined)

    const probeReady = await fetch(origins.probe, {
      method: "HEAD",
      redirect: "manual",
      signal: AbortSignal.timeout(5000)
    }).catch(() => undefined)

    if (docsReady?.status === 200 && probeReady?.status === 404) {
      break
    }

    report.readiness = [docsReady?.status, probeReady?.status]
    assert.ok(attempt < 15 && (attempt < 2 || probeReady?.status !== 500))
    await delay(2000, undefined, { signal })
  }

  report.phase = "alarm-trigger"

  const denied = await fetch(origins.probe, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)])
  })

  assert.equal(denied.status, 404)

  const response = await fetch(origins.probe, {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
    redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)])
  })

  assert.equal(response.status, 200)

  const expected = createHash("sha256")
    .update(JSON.stringify(Object.values(credentials)))
    .digest()

  assert.ok(expected.equals(Buffer.from(await response.arrayBuffer())))
  report.B3 = { types, runtimeDigestMatched: true }
  report.phase = "static-assets"
  const requests = await Evidence.inspectDocs(origins.docs, assets, signal)

  report.phase = "stored-logs"

  for (let attempt = 0; attempt < 24; attempt++) {
    await delay(5000, undefined, { signal })
    const events = await cf.logs(cf.probe, from)
    Evidence.noLeaks(events, secrets)
    const evidence = Evidence.alarmEvidence(events, version)

    if (evidence) {
      const staticEvents = await cf.logs(cf.docs, from)
      Evidence.noLeaks(staticEvents, secrets)
      report.B11 = { ...evidence, privateMarkersAbsent: true }

      report.B13 = {
        requests,
        assetsOnly: true,
        storedEvents: staticEvents.length,
        applicationTelemetry: "not applicable: no user script"
      }

      return
    }
  }

  assert.fail("No stored sanitized alarm")
}

let mustClean: Cloudflare | undefined
let prepared = false

try {
  report.phase = "prepare"
  console.error(`Hosted qualification: ${stage}`)

  if (cleanupOnly) {
    assert.ok((await lstat(directory)).isDirectory())
  } else {
    await mkdir(join(import.meta.dirname, ".alchemy"), { recursive: true })
    await mkdir(directory)
    prepared = true

    for (const script of ["Build", "Qualify"]) {
      await run(process.execPath, [`hosting/${script}.ts`], {
        cwd: website,
        env,
        signal,
        timeout: 180_000,
        maxBuffer: 8_000_000
      })
    }
  }

  report.phase = "profile"
  const cf = await connect(stage)

  if (cleanupOnly) {
    mustClean = cf
  } else {
    report.phase = "preflight"
    const origins = await cf.origins()
    const from = Date.now() - 60_000
    assert.equal((await cf.logs(cf.probe, from)).length, 0)
    assert.ok(empty(await cf.inventory()))
    report.phase = "plan"
    const plan = await alchemy("plan")
    const output = plan.stdout + plan.stderr
    assert.match(output, /Plan: 2 to create, 2 binding changes\s*$/m)

    for (const resource of ["Docs", "Probe", "Probe/HOSTED_RUN", "Probe/HostedFailure"]) {
      assert.ok(output.includes(`[${resource}] create`))
    }

    assert.ok(output.includes(cf.docs) && output.includes(cf.probe))
    signal.throwIfAborted()
    report.phase = "deploy"
    mustClean = cf
    await alchemy("deploy")
    signal.throwIfAborted()
    await qualify(cf, origins, from)
  }

  report.phase = "complete"
} catch (error) {
  report.failure = location(error) ?? "command"
} finally {
  if (mustClean) {
    try {
      await cleanup(mustClean)
    } catch (error) {
      report.cleanup = "unverified"
      report.cleanupFailure = location(error) ?? "command"
    }
  } else if (prepared) {
    await rm(directory, { recursive: true })
  }
}

if (report.phase === "complete" && report.cleanup === "verified" && !signal.aborted) {
  report.status = cleanupOnly ? "CLEANED" : "PASS"
} else {
  process.exitCode = 1
}

console.log(JSON.stringify({ ...report, finished: new Date().toISOString() }, null, 2))
