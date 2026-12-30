import { createRequire } from "node:module"
import { Socket } from "node:net"
import { fileURLToPath } from "node:url"
import { assert } from "chai"

const resolve = createRequire(import.meta.url).resolve
const adapters = process.argv[2] === "public-api"
const location = new URL("./node_modules/effect-jobs/", import.meta.url)
const manifest: unknown = createRequire(import.meta.url)(fileURLToPath(new URL("package.json", location)))

// Do not import Effect before the side-effect probes are armed.
const field = (value: unknown, key: string): unknown => {
  assert(
    value && typeof value === "object" && Object.getOwnPropertyDescriptor(value, key) !== undefined,
    `Missing ${key}`
  )

  return Object.getOwnPropertyDescriptor(value, key)?.value
}

const paths = field(manifest, "exports")
const missing = ["pg", "@effect/sql-pg", "vitest", "@effect/vitest"]

const absent = [...missing, ...((!adapters && ["alchemy", "drizzle-orm"]) || [])]

// oxlint-disable-next-line effecttsgo/prefer-effect-array -- Test dependency resolution before loading Effect.
absent.forEach((name) => {
  assert.throws(() => resolve(name), /Cannot find|ModuleNotFound/)
})

const entries: Record<string, string[]> = {
  "effect-jobs": ["Job", "Jobs", "Payload", "Policy", "Retry", "Run", "Trigger"],
  "effect-jobs/testing": ["layer", "make"],
  "effect-jobs/workflow": ["SubmissionFailed", "dispatch", "execute", "redeliver"],
  "effect-jobs/cli": ["make"],
  ...(adapters && {
    "effect-jobs/postgres": ["layer", "make", "migration"],
    "effect-jobs/sqlite": ["layer", "make", "migration"],
    "effect-jobs/alchemy": ["coordinator", "durableObject"]
  })
}

// oxlint-disable-next-line effect-jobs/no-loop -- Check imports sequentially before any Effect module is loaded.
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

  // oxlint-disable-next-line effect-jobs/no-await -- The import probe must run before loading Effect.
  await import(name).then(
    () => assert.fail(`Unexpected private export: ${name}`),
    () => undefined
  )
}

const exportsByModule = new Map<string, readonly string[]>()
const calls = new Set<string>()

const forbid = (name: string) => () => {
  calls.add(name)

  return assert.fail(`Import attempted ${name}`)
}

const globals = Object.getOwnPropertyDescriptors(globalThis)
const originals = { setTimeout: globals.setTimeout, setInterval: globals.setInterval, fetch: globals.fetch }
const connect = Object.getOwnPropertyDescriptor(Socket.prototype, "connect")
assert(connect)

// oxlint-disable-next-line effect-jobs/no-try -- Restore host APIs on import failure without preloading the Effect runtime.
try {
  Object.assign(globalThis, {
    setTimeout: forbid("timeout"),
    setInterval: forbid("interval"),
    fetch: forbid("fetch")
  })

  Object.defineProperty(Socket.prototype, "connect", { ...connect, value: forbid("connect") })

  // oxlint-disable-next-line effect-jobs/no-loop -- Import one entry point at a time with the cold-start probes armed.
  for (const specifier in entries) {
    // oxlint-disable-next-line effecttsgo/prefer-effect-string -- Resolve export names before loading Effect.
    const target = field(paths, specifier.replace(/^effect-jobs/, "."))
    const path = field(target, "import")
    assert(typeof path === "string")
    assert.strictEqual(import.meta.resolve(specifier), new URL(path, location).href)
    // oxlint-disable-next-line effect-jobs/no-await -- Importing Effect first would mask startup side effects.
    const namespace: unknown = await import(specifier)
    assert(namespace && typeof namespace === "object")
    // oxlint-disable-next-line effecttsgo/prefer-effect-record -- Snapshot the actual exports before the next import.
    exportsByModule.set(specifier, Object.keys(namespace))
  }
} finally {
  Object.defineProperties(globalThis, originals)
  Object.defineProperty(Socket.prototype, "connect", connect)
}

assert.deepEqual([...calls], [])

// oxlint-disable-next-line effect-jobs/no-await -- Load helpers only after all cold imports have completed.
const { Array, Order } = await import("effect")

Array.forEach(Array.fromIterable(exportsByModule), ([specifier, namespace]) => {
  assert.deepEqual(Array.sortBy<readonly string[]>(Order.String)(namespace), entries[specifier], specifier)
})
