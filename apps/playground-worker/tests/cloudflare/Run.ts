// Packed consumer with disposable local workerd. No deployment, secrets, DB or containers.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import * as fs from "node:fs"
import { join, resolve } from "node:path"
import manifest from "../../../../package.json" with { type: "json" }
import { installedConsumer } from "../../../../scripts/InstalledConsumer.ts"
import * as Drizzle from "../../../../tests/qualification/DrizzleSnapshot.ts"
import worker from "../../package.json" with { type: "json" }

assert.equal(process.version, "v24.15.0")
const root = resolve(import.meta.dirname, "../../../..")
const evidenceRoot = join(root, ".toolchain/cloudflare")
fs.mkdirSync(evidenceRoot, { recursive: true })
const evidence = fs.mkdtempSync(join(evidenceRoot, "run-"))
using fixture = installedConsumer("cloudflare", evidence)
const consumer = fixture.directory
const steps: Array<{ name: string; status: number | null; signal: NodeJS.Signals | null }> = []
const startedAt = Date.now()

const run = (name: string, command: string, args: string[], cwd = consumer) => {
  const result = spawnSync(command, args, {
    cwd,
    timeout: Math.min(600_000, Math.max(1, 45 * 60_000 - (Date.now() - startedAt))),
    encoding: "utf8",
    maxBuffer: 8 * 1024 * 1024
  })

  fs.writeFileSync(join(evidence, `${name}.log`), (result.stdout ?? "") + (result.stderr ?? ""))
  steps.push({ name, status: result.status, signal: result.signal })
  fs.writeFileSync(join(evidence, "steps.json"), JSON.stringify(steps, null, 2) + "\n")
  assert.equal(result.status, 0, `${name} failed; retained evidence: ${evidence}`)

  return result.stdout
}

const hash = (path: string) => createHash("sha256").update(fs.readFileSync(path)).digest("hex")

const archive = process.env.EFFECT_JOBS_ARCHIVE
  ? resolve(process.env.EFFECT_JOBS_ARCHIVE)
  : join(evidence, `${manifest.name}-${manifest.version}.tgz`)

if (!process.env.EFFECT_JOBS_ARCHIVE) {
  run("pack", "npm", ["pack", "--ignore-scripts", "--pack-destination", evidence], root)
}

const inventory = run("inventory", "tar", ["-tzf", archive], root).trim().split("\n")
assert(inventory.includes("package/package.json"))
assert(inventory.every((file) => !/^package\/(apps|packages|node_modules|src)\//.test(file)))
const tools = worker.devDependencies

fs.writeFileSync(
  join(consumer, "package.json"),
  JSON.stringify(
    {
      private: true,
      type: "module",
      dependencies: {
        "effect-jobs": `file:${archive}`,
        effect: worker.dependencies.effect,
        "@effect/sql-pg": worker.dependencies["@effect/sql-pg"],
        "drizzle-orm": Drizzle.drizzleSource,
        pg: tools.pg,
        "@types/pg": tools["@types/pg"],
        miniflare: tools.miniflare,
        esbuild: tools.esbuild,
        typescript: manifest.devDependencies.typescript,
        "@types/node": manifest.devDependencies["@types/node"],
        "@cloudflare/workers-types": tools["@cloudflare/workers-types"]
      }
    },
    null,
    2
  )
)

run("install", "npm", ["install", "--ignore-scripts", "--no-audit", "--no-fund"])
run("dependency-tree", "npm", ["ls", "--all"])
fs.copyFileSync(join(consumer, "package-lock.json"), join(evidence, "consumer-lock.json"))

const resolvedGraph = Drizzle.checkInstalledGraph(consumer, {
  "@effect/sql-pg": worker.dependencies["@effect/sql-pg"],
  pg: tools.pg,
  miniflare: tools.miniflare
})

for (const exported of Object.values(manifest.exports)) {
  for (const path of [exported.import, exported.types]) {
    assert.equal(hash(join(root, path)), hash(join(consumer, "node_modules/effect-jobs", path)))
  }
}

for (const file of ["WorkerdProbe.mts", "Workerd.ts", "CloudflareModule.d.mts", "OptionalWorker.ts"]) {
  fs.writeFileSync(
    join(consumer, file),
    fs
      .readFileSync(join(import.meta.dirname, file.endsWith(".mts") ? `${file}.txt` : file), "utf8")
      .replace("../../src/cloudflare/WakeCycle.js", "./WakeCycle.js")
  )
}

fs.copyFileSync(
  join(root, "apps/playground-worker/src/cloudflare/WakeCycle.ts"),
  join(consumer, "WakeCycle.ts")
)

fs.writeFileSync(
  join(consumer, "tsconfig.json"),
  JSON.stringify({
    compilerOptions: {
      target: "ES2022",
      module: "NodeNext",
      moduleResolution: "NodeNext",
      strict: true,
      skipLibCheck: false,
      exactOptionalPropertyTypes: true,
      noUncheckedIndexedAccess: true,
      lib: ["ES2022", "DOM", "ESNext.Disposable"],
      types: ["node"],
      noEmit: true
    },
    include: ["WakeCycle.ts", "WorkerdProbe.mts", "CloudflareModule.d.mts", "OptionalWorker.ts"]
  })
)

// Driver optionality: separately qualify pg and native Drizzle imports on Node;
// no transaction, SQL or migration is executed by these inert imports.
const optional = run("optional-node-imports", "node", [
  "--input-type=module",
  "-e",
  'import worker from "./OptionalWorker.ts"; console.log(await worker.fetch().text())'
])

assert.deepEqual(JSON.parse(optional), { pgClientConstructor: "function", nativeDrizzleFactory: "function" })
run("types", "node", ["node_modules/typescript/bin/tsc", "-p", "tsconfig.json"], consumer)

run("bundle", join(consumer, "node_modules/.bin/esbuild"), [
  "WorkerdProbe.mts",
  "--bundle",
  "--platform=node",
  "--format=esm",
  "--external:cloudflare:*",
  "--external:node:*",
  "--outfile=Worker.js"
])

run("workerd", "node", ["Workerd.ts", "native"])

run("optional-bundle", join(consumer, "node_modules/.bin/esbuild"), [
  "OptionalWorker.ts",
  "--bundle",
  "--platform=node",
  "--format=esm",
  "--external:node:*",
  "--external:pg-native",
  '--banner:js=import { createRequire } from "node:module"; const require = createRequire("/worker.js");',
  "--outfile=OptionalWorker.js"
])

run("optional-workerd", "node", ["Workerd.ts", "optional"])

fs.writeFileSync(
  join(evidence, "receipt.json"),
  JSON.stringify(
    {
      node: process.version,
      resolvedGraph,
      archiveSha256: hash(archive),
      bundleSha256: hash(join(consumer, "Worker.js")),
      sourceSha256: hash(join(consumer, "WakeCycle.ts")),
      probeSha256: hash(join(consumer, "WorkerdProbe.mts")),
      optionalBundleSha256: hash(join(consumer, "OptionalWorker.js")),
      harnessSha256: hash(import.meta.filename),
      workerdHarnessSha256: hash(join(consumer, "Workerd.ts")),
      optionalHarnessSha256: hash(join(consumer, "OptionalWorker.ts")),
      compatibilityDate: "2026-10-01",
      compatibilityFlags: ["nodejs_compat"],
      postgres: "NotTested: no authorized resource",
      hosted: "NotTested: no deployment authorization",
      steps
    },
    null,
    2
  ) + "\n"
)

console.log(`Local packed/workerd evidence: ${resolve(evidence)}`)
