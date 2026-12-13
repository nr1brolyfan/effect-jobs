import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import * as fs from "node:fs"
import { join, resolve } from "node:path"
import manifest from "../../../package.json" with { type: "json" }
import { installedConsumer } from "../../../scripts/InstalledConsumer.ts"
import { publicModules } from "../../../scripts/SourceExports.ts"
import * as Snapshot from "../DrizzleSnapshot.ts"

assert(process.env.EFFECT_JOBS_ARCHIVE, "EFFECT_JOBS_ARCHIVE must name the immutable local tarball")
const archive = resolve(process.env.EFFECT_JOBS_ARCHIVE)
const digest = () => createHash("sha256").update(fs.readFileSync(archive)).digest("hex")
const archiveSha256 = digest()
Snapshot.checkDevelopmentPin(manifest)
using consumer = installedConsumer("public-api")
const work = consumer.directory
const write = (file: string, text: string) => fs.writeFileSync(join(work, file), text)
const json = (file: string, value: unknown) => write(file, JSON.stringify(value, null, 2) + "\n")

const run = (name: string, command: string, args: readonly string[], expected = 0) => {
  const result = spawnSync(command, args, {
    cwd: work,
    timeout: 60_000,
    encoding: "utf8",
    maxBuffer: 4 * 1024 * 1024
  })

  write(`${name}.log`, (result.stdout ?? "") + (result.stderr ?? ""))
  assert.ifError(result.error)
  assert.equal(result.status, expected, `${name} failed; retained log ${consumer.evidence}`)

  return result.stdout
}

const tools = {
  typescript: manifest.devDependencies.typescript,
  "@types/node": manifest.devDependencies["@types/node"]
}

json("package.json", {
  private: true,
  type: "module",
  dependencies: {
    "effect-jobs": `file:${archive}`,
    effect: Snapshot.effectVersion,
    "drizzle-orm": Snapshot.drizzleSource,
    ...tools
  }
})

run("install", "npm", ["install", "--strict-peer-deps", "--ignore-scripts", "--no-audit", "--no-fund"])
const graph = Snapshot.checkInstalledGraph(work, { "effect-jobs": manifest.version, ...tools })
assert.equal(digest(), archiveSha256)

const sourceToPublic = new Map(
  publicModules(manifest).map((module) => [
    module.source.replace(/\.ts$/, ".js"),
    module.subpath === "." ? "effect-jobs" : `effect-jobs/${module.name}`
  ])
)

const publicImports = (source: string) =>
  fs
    .readFileSync(resolve(import.meta.dirname, source), "utf8")
    .replace(/"(?:\.\.\/)+(src\/[^"\n]+\.js)"/g, (_match, path: string) => {
      const specifier = sourceToPublic.get(path)
      assert(specifier, `Not a public source import: ${path}`)

      return JSON.stringify(specifier)
    })

const fixtures = {
  ProducerBindings: "producer-bindings",
  CatalogTypes: "catalog",
  GroupSelectionTypes: "catalog-group-selection",
  BuilderTypes: "groups",
  ScheduleTypes: "schedule",
  WorkerTypes: "worker",
  GroupWorkerTypes: "group-worker",
  ProducerTypes: "producer-binding",
  DefinitionTypes: "definitions",
  PersistenceNames: "persistence-names",
  Retry: "retry-policy",
  Operators: "operators",
  Repairs: "repair-operators"
}

for (const [target, source] of Object.entries(fixtures)) {
  write(`${target}.mts`, publicImports(`../../types/${source}.ts`))
}

write("EncryptedFixture.mts", publicImports("../../core/codec/EncryptedFixture.ts"))

write(
  "Runtime.mts",
  publicImports("Runtime.ts").replace('"../../core/codec/EncryptedFixture.js"', '"./EncryptedFixture.mjs"')
)

const types = publicImports("../../types/api-refinements.ts").replace(
  '"../core/codec/EncryptedFixture.js"',
  '"./EncryptedFixture.mjs"'
)

write("Types.mts", types)
const boundary = types.indexOf("makeJobTables({")
assert(boundary > 0, "Expected Drizzle examples after the core API assertions")

write(
  "Strict.mts",
  types
    .slice(0, boundary)
    .replace(/^import .*from "drizzle-orm(?:\/pg-core)?"\n/gm, "")
    .replace(/^import \{ makeJobTables \}.*\n/gm, "")
)

const compilerOptions = {
  target: "ES2022",
  module: "NodeNext",
  moduleResolution: "NodeNext",
  strict: true,
  exactOptionalPropertyTypes: true,
  noUncheckedIndexedAccess: true,
  skipLibCheck: true,
  types: ["node"],
  outDir: "compiled"
}

json("tsconfig.json", { compilerOptions, include: ["*.mts"] })

json("tsconfig.strict.json", {
  compilerOptions: { ...compilerOptions, skipLibCheck: false, noEmit: true },
  include: [
    "Strict",
    "Retry",
    "EncryptedFixture",
    "Runtime",
    "Operators",
    "Repairs",
    "CatalogTypes",
    "GroupSelectionTypes",
    "BuilderTypes",
    "WorkerTypes",
    "GroupWorkerTypes",
    "ScheduleTypes",
    "ProducerTypes",
    "DefinitionTypes"
  ].map((name) => `${name}.mts`)
})

const tsc = "node_modules/typescript/bin/tsc"
run("public-types", process.execPath, [tsc, "-p", "tsconfig.json"])
run("strict-core", process.execPath, [tsc, "-p", "tsconfig.strict.json"])

// Recompile the same catalog fixtures without suppressions. A failure elsewhere
// must not count as a successful negative control.
const negative = (name: "Catalog" | "GroupSelection", label: string, config: string) => {
  const file = `${name}Negative.mts`
  const source = fs.readFileSync(join(work, `${name}Types.mts`), "utf8")
  write(file, source.replace(/^.*@ts-expect-error.*\n/gm, ""))
  json(config, { compilerOptions: { ...compilerOptions, noEmit: true, incremental: false }, include: [file] })
  const output = run(label, process.execPath, [tsc, "-p", config], 1)

  const codes = Array.from(output.matchAll(/^.*error TS(\d+):/gm), (entry) => {
    assert(entry[0].startsWith(`${file}(`), `Unexpected diagnostic: ${entry[0]}`)
    assert(entry[1])

    return entry[1]
  })

  return { output, codes }
}

const catalog = negative("Catalog", "catalog-negative", "tsconfig.negative.json")
assert.equal(catalog.codes.length, 8)
assert(catalog.codes.every((code) => ["2322", "2339", "2739", "2345"].includes(code)))

for (const proof of ["toLayer", "JobApi", "Complete", "missing"]) {
  assert(catalog.output.includes(proof), `Missing negative diagnostic ${proof}`)
}

const selection = negative(
  "GroupSelection",
  "group-selection-negative",
  "tsconfig.group-selection-negative.json"
)

assert.deepEqual(
  selection.codes.sort((a, b) => a.localeCompare(b)),
  ["2322", "2339", "2345", "2345", "2345", "2345", "2345"]
)

assert(selection.output.includes("never"))

for (const runtime of ["node", "bun"]) {
  run(`${runtime}-runtime`, runtime, ["compiled/Runtime.mjs"])
}

json("receipt.json", {
  archiveSha256,
  graph,
  publicTypes: "PASS",
  catalogNegativeControls: "PASS rejected stripped expect-error fixture",
  groupSelectionControls:
    "PASS seven stripped selection/installation rejections; literal composition preserves missing services",
  strictCoreDeclarations: "PASS skipLibCheck:false",
  drizzleDeclarations: "skipLibCheck:true; full declarations audited separately by the native runner",
  runtimes: ["node", "bun"]
})

console.log(`Packed new API qualification PASS; receipts ${consumer.evidence}`)
