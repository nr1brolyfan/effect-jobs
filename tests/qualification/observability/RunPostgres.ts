import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import * as fs from "node:fs"
import { join, resolve } from "node:path"
import { database } from "../../postgresql/QualificationDatabase.ts"

const root = resolve(import.meta.dirname, "../../..")
const base = join(root, ".toolchain/observability/postgres")
fs.mkdirSync(base, { recursive: true })
const directory = fs.mkdtempSync(join(base, "run-"))
console.log(`PostgreSQL evidence: ${directory}`)
const now = () => new Date().toISOString()
const startedAt = now()
const deadline = new Date(Date.now() + 15 * 60_000).toISOString()

const resource = database({
  directory,
  name: `effect-jobs-observability-${randomUUID()}`,
  labels: {
    project: "52ccc13e-4995-4a3f-be37-6f4cf6bebe3e",
    issue: "UPVE-2740",
    owner: "observability-qualification",
    deadline
  },
  image: "postgres:16.15-alpine@sha256:721873c34ceb9f8d8fc265984940dc982404c105f19ad51be9fdc5970a6080ea",
  storage: "tmpfs",
  user: "observability_probe"
})

const gates: {
  name: string
  command: string[]
  exit: number | null
  startedAt: string
  finishedAt: string
  logSha256: string
}[] = []

let interrupted = false

const interrupt = () => {
  interrupted = true
}

process.once("SIGINT", interrupt)
process.once("SIGTERM", interrupt)
let complete = false
let removed = false

try {
  const connection = await resource.start(() => interrupted)

  const gate = (name: string, command: [string, ...string[]], extra: NodeJS.ProcessEnv = {}) => {
    const timeout = Math.min(240_000, Date.parse(deadline) - Date.now())
    assert(!interrupted && timeout > 0, "PostgreSQL qualification interrupted or expired")
    const start = now()

    const result = spawnSync(command[0], command.slice(1), {
      cwd: root,
      env: { ...process.env, ...connection.env, ...extra },
      encoding: "utf8",
      timeout,
      killSignal: "SIGKILL",
      maxBuffer: 16 * 1024 * 1024
    })

    const log = connection.redact((result.stdout ?? "") + (result.stderr ?? ""))
    fs.writeFileSync(join(directory, `${name}.log`), log)

    gates.push({
      name,
      command,
      exit: result.status,
      startedAt: start,
      finishedAt: now(),
      logSha256: createHash("sha256").update(log).digest("hex")
    })

    console.log(`${name}: ${result.status}`)
    assert.ifError(result.error)
  }

  for (const runtime of ["node", "bun"]) {
    gate(`source-${runtime}`, ["bun", "run", `test:postgresql:${runtime}`], {
      PG_EVIDENCE_FILE: join(directory, `${runtime}-evidence.json`)
    })
  }

  if (process.env.EFFECT_JOBS_ARCHIVE) {
    gate("installed", ["node", "scripts/qualify-postgresql.ts"])
    gate("native", ["node", "tests/qualification/drizzle-native/Run.ts"])
  }

  complete = !interrupted && gates.every((gate) => gate.exit === 0)
} finally {
  try {
    resource.remove()
    removed = true
  } finally {
    process.removeListener("SIGINT", interrupt)
    process.removeListener("SIGTERM", interrupt)
    const status = complete && removed && resource.privateConfigRemoved ? "PASS" : "FAIL"

    const receipt = {
      startedAt,
      deadline,
      gates,
      status,
      cleanup: { container: resource.id, removed, absent: removed },
      privateConfigRemoved: resource.privateConfigRemoved,
      finishedAt: now()
    }

    fs.writeFileSync(join(directory, "receipt.json"), JSON.stringify(receipt, null, 2) + "\n")
    console.log(status)

    if (status === "FAIL") {
      process.exitCode = 1
    }
  }
}
