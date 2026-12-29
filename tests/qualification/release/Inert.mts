import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { Socket } from "node:net"

const resolve = createRequire(import.meta.url).resolve
const adapters = process.argv[2] === "public-api"
const location = new URL("./node_modules/effect-jobs/", import.meta.url)
const manifest: unknown = JSON.parse(readFileSync(new URL("package.json", location), "utf8"))

// Do not import Effect before the side-effect probes are armed.
const field = (value: unknown, key: string): unknown => {
  assert(value && typeof value === "object" && Object.hasOwn(value, key), `Missing ${key}`)

  return Object.getOwnPropertyDescriptor(value, key)?.value
}

const paths = field(manifest, "exports")
const missing = ["pg", "@effect/sql-pg", "vitest", "@effect/vitest"]

if (!adapters) {
  missing.push("alchemy", "drizzle-orm")
}

for (const name of missing) {
  assert.throws(() => resolve(name), /Cannot find|ModuleNotFound/)
}

const entries: Record<string, string[]> = {
  "effect-jobs": ["Job", "Jobs", "Payload", "Policy", "Retry", "Run", "Trigger"],
  "effect-jobs/testing": ["layer", "make"],
  "effect-jobs/workflow": ["SubmissionFailed", "dispatch", "execute", "redeliver"],
  "effect-jobs/cli": ["make"]
}

if (adapters) {
  entries["effect-jobs/postgres"] = ["layer", "make", "migration"]
  entries["effect-jobs/sqlite"] = ["layer", "make", "migration"]
  entries["effect-jobs/alchemy"] = ["coordinator", "durableObject"]
}

for (const path of [
  "Job",
  "JobApi",
  "Testing",
  "PostgreSqlJobs",
  "DurableObjectSqlite",
  "dist/index.js",
  "core/Store"
]) {
  const name = `effect-jobs/${path}`
  assert.throws(() => resolve(name))
  await assert.rejects(import(name))
}

const calls: string[] = []

const forbid = (name: string) => () => {
  calls.push(name)
  throw new Error(`Import attempted ${name}`)
}

const { setTimeout, setInterval, fetch } = globalThis
const connect = Object.getOwnPropertyDescriptor(Socket.prototype, "connect")
assert(connect)

try {
  Object.assign(globalThis, {
    setTimeout: forbid("timeout"),
    setInterval: forbid("interval"),
    fetch: forbid("fetch")
  })

  Socket.prototype.connect = forbid("connect")

  for (const [specifier, expected] of Object.entries(entries)) {
    const target = field(paths, specifier.replace(/^effect-jobs/, "."))
    const path = field(target, "import")
    assert(typeof path === "string")
    assert.equal(import.meta.resolve(specifier), new URL(path, location).href)
    const namespace: unknown = await import(specifier)
    assert(namespace && typeof namespace === "object")
    assert.deepEqual(Object.keys(namespace).sort(), expected, specifier)
  }
} finally {
  Object.assign(globalThis, { setTimeout, setInterval, fetch })
  Object.defineProperty(Socket.prototype, "connect", connect)
}

assert.deepEqual(calls, [])
