import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, copyFileSync, readFileSync, writeFileSync, symlinkSync } from "node:fs"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import * as Schema from "effect/Schema"
import manifest from "../package.json" with { type: "json" }
import * as Drizzle from "../tests/qualification/DrizzleSnapshot.ts"
import { installedConsumer } from "./InstalledConsumer.ts"
import { publicModules } from "./SourceExports.ts"

// Foreground, finite qualification. Retain the receipts independently of the install.
const root = fileURLToPath(new URL("../", import.meta.url))
const resources = process.env.D6_RESOURCE_DIRECTORY
assert(resources, "D6_RESOURCE_DIRECTORY is required; skipped PG is not qualification")
const decodeOwnership = Schema.decodeSync(Schema.fromJsonString(Schema.Struct({ deadline: Schema.String })))
const ownership = decodeOwnership(readFileSync(join(resources, "ownership.json"), "utf8"))
assert(Date.now() < Date.parse(ownership.deadline) - 60000, "PG deadline reached")
using fixture = installedConsumer("postgresql")
const directory = fixture.directory

const run = (command: string, args: string[], extra: NodeJS.ProcessEnv = {}) => {
  const output = execFileSync(command, args, {
    cwd: directory,
    env: { ...process.env, ...extra },
    timeout: 60000,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"]
  })

  process.stdout.write(output)

  return output
}

const sourceToPublic = new Map(
  publicModules(manifest).map((module) => [
    module.source.replace(/\.ts$/, ".js"),
    module.subpath === "." ? "effect-jobs" : `effect-jobs/${module.name}`
  ])
)

const archive = resolve(process.env.EFFECT_JOBS_ARCHIVE ?? "")
assert(process.env.EFFECT_JOBS_ARCHIVE, "EFFECT_JOBS_ARCHIVE must name the immutable qualified tarball")
const entries = run("tar", ["-tzf", archive]).trim().split("\n")

assert(
  entries.every((entry) =>
    /^package\/(dist\/|specs\/|docs\/observability(?:-checklist)?\.md$|package.json$|README.md$|CHANGELOG.md$|LICENSE$)/.test(
      entry
    )
  )
)

for (const target of Object.values(manifest.exports)) {
  for (const path of Object.values(target)) {
    assert(entries.includes(`package/${path.slice(2)}`))
  }
}

writeFileSync(
  join(directory, "package.json"),
  JSON.stringify({
    private: true,
    type: "module",
    dependencies: { "effect-jobs": `file:${archive}`, effect: "4.1.3" }
  })
)

const installOptions = ["--strict-peer-deps", "--ignore-scripts", "--no-audit", "--no-fund"]
run("npm", ["install", ...installOptions])

// No optional peers installed: core and non-Drizzle jobs imports must stay inert.
writeFileSync(
  join(directory, "imports.mjs"),
  `
import assert from "node:assert/strict"
import { createRequire } from "node:module"
const require = createRequire(import.meta.url)
for (const peer of ["pg", "drizzle-orm"]) assert.throws(() => require.resolve(peer))
for (const subpath of ${JSON.stringify(Object.keys(manifest.exports).filter((key) => key !== "./PostgreSqlDrizzleSchema"))}) {
  await import(subpath === "." ? "effect-jobs" : "effect-jobs/" + subpath.slice(2))
}
console.log("all core/non-Drizzle public imports PASS without SQL peers")
`
)

run("node", ["imports.mjs"])
run("bun", ["imports.mjs"])

run("npm", [
  "install",
  ...installOptions,
  "--save-exact",
  "pg@8.23.0",
  Drizzle.drizzleSource,
  "vitest@4.1.11",
  "typescript@7.0.2",
  "@types/node@26.4.1",
  "@types/pg@8.20.0"
])

run("npm", ["ci", ...installOptions])
Drizzle.checkInstalledGraph(directory)

// Reuse the author's unchanged real-PG oracle against packed production bytes.
// Only production imports change; runtime tests use public package exports.
const suites = [
  "tests/postgresql/Jobs.test.ts",
  "tests/postgresql/AttemptHistory.test.ts",
  "tests/postgresql/Repeat.test.ts",
  "tests/core/codec/PayloadCodec.test.ts"
]

for (const pathName of [
  "tests/qualification/Resource.mjs",
  "tests/qualification/Resource.d.mts",
  ...suites,
  "tests/core/codec/EncryptedFixture.ts",
  "tests/postgresql/Adapter.ts",
  "tests/contracts/ClaimReserve.ts",
  "tests/qualification/d6-pg/ApplicationTransactions.ts",
  "tests/qualification/d6-pg/PgDriver.ts"
]) {
  const destination = join(directory, pathName)
  mkdirSync(resolve(destination, ".."), { recursive: true })

  const source = readFileSync(join(root, pathName), "utf8").replace(
    /"((?:\.\.\/){2,3}src\/[^"\n]+\.js)"/g,
    (_match, specifier: string) => {
      const path = resolve(root, pathName, "..", specifier)
      const publicImport = sourceToPublic.get(path.slice(root.length))
      assert(publicImport, `Not a public source import: ${specifier}`)

      return JSON.stringify(publicImport)
    }
  )

  writeFileSync(destination, source)
}

const upgradeFixture = "tests/postgresql/fixtures/BeforeAttemptHistory.sql"
mkdirSync(join(directory, "tests/postgresql/fixtures"), { recursive: true })
copyFileSync(join(root, upgradeFixture), join(directory, upgradeFixture))
mkdirSync(join(directory, "specs"), { recursive: true })

copyFileSync(
  join(directory, "node_modules/effect-jobs/specs/postgresql-jobs.md"),
  join(directory, "specs/postgresql-jobs.md")
)

symlinkSync(join(directory, "node_modules"), join(directory, "tests/postgresql/node_modules"), "dir")

writeFileSync(
  join(directory, "vitest.config.ts"),
  `import { defineConfig } from "vitest/config"
export default defineConfig({ test: { include: ${JSON.stringify(suites)} } })\n`
)

writeFileSync(
  join(directory, "types.ts"),
  `
import { Duration, Effect, Layer } from "effect"
import * as Jobs from "effect-jobs/PostgreSqlJobs"
import * as Tables from "effect-jobs/PostgreSqlSchema"
import { PostgreSqlApplication, type ApplicationAdapter } from "effect-jobs/PostgreSqlTransaction"
declare const adapter: ApplicationAdapter
const mapping = Tables.tables({ schema: "installed", jobsTable: "tasks", payloadsTable: "artifacts" })
const program: Effect.Effect<Jobs.Service, Tables.PostgreSqlConfigurationError> = Jobs.make({ ...mapping, operationResponseBudget: Duration.millis(100) }).pipe(Effect.provideService(PostgreSqlApplication, adapter))
const layer = Jobs.layerNoDeps({ ...mapping, operationResponseBudget: Duration.millis(100) }).pipe(Layer.provide(Layer.succeed(PostgreSqlApplication, adapter)))
void program; void layer
`
)

writeFileSync(
  join(directory, "tsconfig.json"),
  JSON.stringify({
    compilerOptions: {
      target: "ES2022",
      module: "NodeNext",
      moduleResolution: "NodeNext",
      strict: true,
      exactOptionalPropertyTypes: true,
      skipLibCheck: false,
      noEmit: true,
      types: ["node"]
    },
    include: ["types.ts"]
  })
)

run("node", ["node_modules/typescript/bin/tsc", "-p", "tsconfig.json"])

writeFileSync(
  join(directory, "drizzle-types.ts"),
  `
import * as Drizzle from "effect-jobs/PostgreSqlDrizzleSchema"
import { getTableConfig } from "drizzle-orm/pg-core"
const config = getTableConfig(Drizzle.makeJobTables({ schema: "installed" }).jobs)
void config
`
)

writeFileSync(
  join(directory, "tsconfig.drizzle.json"),
  JSON.stringify({
    extends: "./tsconfig.json",
    include: ["drizzle-types.ts"]
  })
)

run("node", ["node_modules/typescript/bin/tsc", "-p", "tsconfig.drizzle.json"])

writeFileSync(
  join(directory, "drizzle-import.mjs"),
  `
import assert from "node:assert/strict"
import { makeAttemptHistoryTable, makeJobTables } from "effect-jobs/PostgreSqlDrizzleSchema"
import { getTableConfig } from "drizzle-orm/pg-core"
const tables = makeJobTables({ schema: "installed", jobsTable: "tasks", payloadsTable: "artifacts" })
const jobs = getTableConfig(tables.jobs)
const payloads = getTableConfig(tables.payloads)
assert.equal(jobs.schema, "installed")
assert.equal(jobs.name, "tasks")
assert.equal(payloads.name, "artifacts")
assert.equal(payloads.foreignKeys.length, 1)
assert.equal(jobs.indexes.length, 4)
assert.equal(jobs.checks.length, 11)
assert.equal(jobs.foreignKeys.length, 1)
assert.equal(jobs.foreignKeys[0].onDelete, "set null")
const history = getTableConfig(makeAttemptHistoryTable(tables))
assert.equal(history.schema, "installed")
assert.equal(history.foreignKeys[0].onDelete, "cascade")
assert.equal(history.foreignKeys[0].reference().foreignTable, tables.jobs)
assert.deepEqual(history.primaryKeys[0].columns.map((column) => column.name), ["job_id", "lifecycle_version"])
console.log("installed Drizzle mapping/constraints PASS")
`
)

run("node", ["drizzle-import.mjs"])
run("bun", ["drizzle-import.mjs"])

const decodeReceipt = Schema.decodeSync(
  Schema.fromJsonString(
    Schema.Struct({ runtime: Schema.String, ddl: Schema.Literal(0), savepoints: Schema.Literal(0) })
  )
)

for (const runtime of ["node", "bun"]) {
  const evidence = join(directory, `${runtime}-pg-evidence.json`)

  run(runtime, [...(runtime === "bun" ? ["--bun"] : []), "node_modules/vitest/vitest.mjs", "run"], {
    PG_EXPECT_RUNTIME: runtime,
    PG_EVIDENCE_FILE: evidence
  })

  const receipt = decodeReceipt(readFileSync(evidence, "utf8"))
  assert.equal(receipt.runtime, runtime)
}

console.log(`Installed PostgreSQL qualification PASS; receipts: ${fixture.evidence}`)
