import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { Socket } from "node:net"

const resolve = createRequire(import.meta.url).resolve
const adapters = process.argv[2] === "public-api"
const location = new URL("./node_modules/effect-jobs/", import.meta.url)
const manifest = JSON.parse(readFileSync(new URL("package.json", location), "utf8"))
const missing = ["pg", "@effect/sql-pg", "vitest", "@effect/vitest"]

if (!adapters) {
  missing.push("alchemy", "drizzle-orm")
}

for (const name of missing) {
  assert.throws(() => resolve(name), /Cannot find|ModuleNotFound/)
}

const entries = {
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

const calls = []

/** @param {string} name */
const forbid = (name) => () => {
  calls.push(name)
  throw new Error(`Import attempted ${name}`)
}

const { setTimeout, setInterval, fetch } = globalThis
const connect = Socket.prototype.connect

try {
  globalThis.setTimeout = forbid("timeout")
  globalThis.setInterval = forbid("interval")
  globalThis.fetch = forbid("fetch")
  Socket.prototype.connect = forbid("connect")

  for (const [specifier, expected] of Object.entries(entries)) {
    const target = manifest.exports[specifier.replace(/^effect-jobs/, ".")]
    assert.equal(import.meta.resolve(specifier), new URL(target.import, location).href)
    assert.deepEqual(Object.keys(await import(specifier)).sort(), expected, specifier)
  }
} finally {
  Object.assign(globalThis, { setTimeout, setInterval, fetch })
  Socket.prototype.connect = connect
}

assert.deepEqual(calls, [])
