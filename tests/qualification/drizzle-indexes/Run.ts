/** Finite app-owned migration generation proof against the immutable artifact. */
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import * as fs from "node:fs"
import { join, relative, resolve } from "node:path"
import manifest from "../../../package.json" with { type: "json" }
import { installedConsumer } from "../../../scripts/InstalledConsumer.ts"
import * as Drizzle from "../DrizzleSnapshot.ts"

const root = resolve(import.meta.dirname, "../../..")
Drizzle.checkDevelopmentPin(manifest)
assert(process.env.EFFECT_JOBS_ARCHIVE, "immutable archive required")
const archive = resolve(process.env.EFFECT_JOBS_ARCHIVE)
const kitVersion = "1.0.0-rc.6"
const directory = join(root, ".toolchain/drizzle-indexes")
fs.mkdirSync(directory, { recursive: true })
const evidence = fs.mkdtempSync(join(directory, "qualified-"))
using fixture = installedConsumer("drizzle-indexes", evidence)
const work = fixture.directory

const run = (name: string, command: string, args: string[]) => {
  const result = spawnSync(command, args, {
    cwd: work,
    timeout: 60000,
    encoding: "utf8",
    maxBuffer: 4 * 1024 * 1024
  })

  fs.writeFileSync(join(evidence, `${name}.log`), (result.stdout ?? "") + (result.stderr ?? ""))
  assert.equal(result.status, 0, `${name} failed; retained log in ${evidence}`)

  return result.stdout
}

fs.writeFileSync(
  join(work, "package.json"),
  JSON.stringify(
    {
      private: true,
      type: "module",
      dependencies: {
        "effect-jobs": `file:${archive}`,
        effect: Drizzle.effectVersion,
        "drizzle-orm": Drizzle.drizzleSource,
        "drizzle-kit": kitVersion
      }
    },
    null,
    2
  ) + "\n"
)

fs.writeFileSync(
  join(work, "tsconfig.json"),
  JSON.stringify({
    compilerOptions: { module: "NodeNext", moduleResolution: "NodeNext" }
  }) + "\n"
)

run("install", "npm", ["install", "--ignore-scripts", "--no-audit", "--no-fund"])

const resolvedGraph = Drizzle.checkInstalledGraph(work, {
  "drizzle-kit": kitVersion
})

fs.writeFileSync(
  join(work, "schema.ts"),
  `
import { sql } from "drizzle-orm"
import { index } from "drizzle-orm/pg-core"
import { makeAttemptHistoryTable, makeJobTables } from "effect-jobs/PostgreSqlDrizzleSchema"
const tables = makeJobTables({ schema: "indexes_fixture", extraIndexes: (jobs) => [
  index("app_jobs_by_state").on(jobs.state.asc(), jobs.id.desc()),
  index("app_jobs_pending").on(sql\`lower(\${jobs.operation})\`).where(sql\`\${jobs.state} = 'Pending'\`)
] })
export const jobs = tables.jobs
export const payloads = tables.payloads
`
)

fs.writeFileSync(
  join(work, "drizzle.config.ts"),
  `export default { dialect: "postgresql", schema: "./schema.ts", out: "./migrations" }\n`
)

const kit = join(work, "node_modules/.bin/drizzle-kit")
run("generate-first", kit, ["generate"])

const migrations = join(work, "migrations")

const files = () =>
  fs
    .readdirSync(migrations, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .sort()

const readSingle = (paths: string[], suffix: string) => {
  const matches = paths.filter((p) => p.endsWith(suffix))
  assert.equal(matches.length, 1)

  return fs.readFileSync(matches[0]!, "utf8")
}

const before = files()
const ddl = readSingle(before, ".sql")
const snapshot = readSingle(before, "snapshot.json")

for (const name of ["app_jobs_by_state", "app_jobs_pending", "_due", "_expired", "_terminal"]) {
  assert(ddl.includes(name), `missing mandatory/custom index ${name}`)
  assert(snapshot.includes(name))
}

assert(/lower\(/i.test(ddl))
assert(ddl.includes("Pending"))
assert(/desc/i.test(ddl))

const hashFiles = (paths: string[]) =>
  Object.fromEntries(
    paths.map((p) => [relative(work, p), createHash("sha256").update(fs.readFileSync(p)).digest("hex")])
  )

const hashes = hashFiles(before)
const second = run("generate-second", kit, ["generate"])
assert(/no (schema )?changes/i.test(second), "unchanged generation must report no changes")
assert.deepEqual(hashFiles(files()), hashes)

fs.appendFileSync(join(work, "schema.ts"), "export const attemptHistory = makeAttemptHistoryTable(tables)\n")
run("generate-history", kit, ["generate"])
const added = files().filter((p) => !before.includes(p))
const historyDdl = readSingle(added, ".sql")
assert.match(historyDdl, /CREATE TABLE "indexes_fixture"\."[^"]+_attempts"/i)
assert.match(historyDdl, /REFERENCES "indexes_fixture"\."jobs"\s*\("id"\) ON DELETE CASCADE/i)
assert.match(historyDdl, /PRIMARY KEY\("job_id","lifecycle_version"\)/i)
assert.match(historyDdl, /CREATE INDEX "[^"]+_attempt_exp"/i)

assert.doesNotMatch(
  historyDdl,
  /(?:ALTER TABLE|DROP TABLE|CREATE TABLE) "indexes_fixture"\."(?:jobs|job_payloads)"/i
)

assert.deepEqual(hashFiles(before), hashes)

const recorded = hashFiles(files())
const unchangedHistory = run("generate-history-unchanged", kit, ["generate"])
assert.match(unchangedHistory, /no (schema )?changes/i)
assert.deepEqual(hashFiles(files()), recorded)
fs.cpSync(migrations, join(evidence, "migrations"), { recursive: true })

fs.writeFileSync(
  join(work, "receipt.json"),
  JSON.stringify(
    {
      archiveSha256: createHash("sha256").update(fs.readFileSync(archive)).digest("hex"),
      orm: Drizzle.drizzleVersion,
      resolvedGraph,
      kit: kitVersion,
      customAndMandatoryDDL: true,
      snapshotRetainsCustom: true,
      repeatedGenerationNoDrop: true,
      hashes,
      historyMigration: {
        sha256: createHash("sha256").update(historyDdl).digest("hex"),
        additive: true,
        repeatedGenerationNoDrop: true
      }
    },
    null,
    2
  ) + "\n"
)

console.log("Drizzle custom/mandatory index DDL + snapshot + unchanged generation PASS")
