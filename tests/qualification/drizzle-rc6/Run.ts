import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import * as fs from "node:fs"
import { join, resolve } from "node:path"
import manifest from "../../../package.json" with { type: "json" }
import { installedConsumer } from "../../../scripts/InstalledConsumer.ts"
import { database } from "../../postgresql/QualificationDatabase.ts"
import { negativeDiagnostics } from "../DrizzleContracts.ts"
import * as Snapshot from "../DrizzleSnapshot.ts"
import pins from "./package.json" with { type: "json" }

const here = import.meta.dirname
const root = resolve(here, "../../..")
assert.equal(process.version, "v24.15.0")
Snapshot.checkDevelopmentPin(manifest)
using fixture = installedConsumer("drizzle-rc6")
const driver = fixture.directory
const evidence = fixture.evidence
console.log(`Drizzle rc.6 evidence: ${evidence}`)

const build = () => {
  execFileSync("bun", ["run", "build"], { cwd: root, stdio: "inherit", timeout: 180_000 })

  return execFileSync(process.execPath, ["scripts/pack-release.ts"], {
    cwd: root,
    encoding: "utf8",
    timeout: 90_000,
    env: { ...process.env, EFFECT_JOBS_ARTIFACT_DIRECTORY: join(evidence, "artifact") }
  }).trim()
}

const archive = resolve(process.env.EFFECT_JOBS_ARCHIVE || build())
const digest = () => createHash("sha256").update(fs.readFileSync(archive)).digest("hex")
const sha256 = digest()
console.log(`Archive SHA-256: ${sha256}`)

execFileSync(process.execPath, ["scripts/check-release.ts", "--metadata-only"], {
  cwd: root,
  stdio: "inherit",
  timeout: 60_000,
  env: { ...process.env, EFFECT_JOBS_ARCHIVE: archive }
})

const npm = (cwd: string, ...args: string[]) =>
  execFileSync("npm", args, {
    cwd,
    timeout: 120_000,
    stdio: ["ignore", "ignore", "inherit"]
  })

const flags = ["--strict-peer-deps", "--ignore-scripts", "--no-audit", "--no-fund"]

// Keep core outside both the checkout and the driver's module search path.
{
  using core = installedConsumer("drizzle-rc6", join(evidence, "core"))

  fs.writeFileSync(
    join(core.directory, "package.json"),
    JSON.stringify({
      private: true,
      type: "module",
      dependencies: { effect: Snapshot.effectVersion }
    })
  )

  npm(core.directory, "install", ...flags, archive)
  npm(core.directory, "ls", "--all")
  Snapshot.verifyDriverIsolation(core.directory, false)

  for (const runtime of ["node", "bun"]) {
    execFileSync(
      runtime,
      [
        "--input-type=module",
        "-e",
        'import "effect-jobs"; import "effect-jobs/JobProducer"; import "effect-jobs/JobWorker"'
      ],
      {
        cwd: core.directory,
        timeout: 30_000,
        stdio: "inherit"
      }
    )
  }
}

for (const name of ["package.json", "package-lock.json", "Workerd.ts"]) {
  fs.copyFileSync(join(here, name), join(driver, name))
}

npm(driver, "ci", ...flags)
npm(driver, "ls", "--all")
npm(driver, "install", ...flags, archive)
npm(driver, "ci", ...flags)
npm(driver, "ls", "--all")
assert.equal(digest(), sha256)
Snapshot.verifyDriverIsolation(driver, true)
const { ["drizzle-orm"]: source, ...tools } = pins.dependencies
assert.equal(source, Snapshot.drizzleSource)
const graph = Snapshot.checkInstalledGraph(driver, { "effect-jobs": manifest.version, ...tools })

// Compile the actual documentation examples and probe together against installed exports.
const suite = "tests/qualification/drizzle-rc6"

for (const path of [
  ...["Transaction", "Rollback", "Worker", "Integration", "Runtime"].map((name) => `${suite}/${name}.mts`),
  "apps/website/examples/docs/Migrations.ts",
  "apps/website/examples/docs/ReportWorkflow.ts",
  "apps/playground-worker/tests/cloudflare/CloudflareModule.d.ts"
]) {
  fs.mkdirSync(resolve(driver, path, ".."), { recursive: true })
  fs.copyFileSync(join(root, path), join(driver, path))
}

const contract = fs
  .readFileSync(join(here, "../drizzle-native/ContractProbes.mts.txt"), "utf8")
  .replace(
    'import * as Pg from "@effect/sql-pg/PgClient"',
    'import { DrizzlePostgresClient as Pg } from "drizzle-orm/postgres/effect"'
  )
  .replaceAll("drizzle-orm/effect-postgres", "drizzle-orm/postgres/effect")
  .replaceAll("Pg.PgClient", "Pg.DrizzlePostgresClient")

fs.writeFileSync(join(driver, "ContractProbes.mts"), contract)
fs.copyFileSync(join(root, "tsconfig.json"), join(driver, "tsconfig.base.json"))

fs.writeFileSync(
  join(driver, "tsconfig.json"),
  JSON.stringify({
    extends: "./tsconfig.base.json",
    compilerOptions: {
      noEmit: false,
      allowImportingTsExtensions: false,
      skipLibCheck: false,
      rootDir: ".",
      outDir: "compiled"
    },
    include: ["ContractProbes.mts", "tests/**/*.mts", "apps/**/*.ts"]
  })
)

execFileSync(
  process.execPath,
  ["node_modules/typescript/bin/tsc", "-p", "tsconfig.json", "--pretty", "false"],
  {
    cwd: driver,
    timeout: 90_000,
    stdio: "inherit"
  }
)

const diagnostics = negativeDiagnostics(driver)
console.log("Bundled driver strict contracts + nine unsuppressed negative controls PASS")

const resource = database({
  directory: evidence,
  user: "postgres",
  name: `effect-jobs-drizzle-${randomUUID()}`,
  storage: "tmpfs",
  image: "postgres:16.15-alpine@sha256:721873c34ceb9f8d8fc265984940dc982404c105f19ad51be9fdc5970a6080ea",
  labels: {
    project: "52ccc13e-4995-4a3f-be37-6f4cf6bebe3e",
    issue: "drizzle-rc6",
    owner: "bundled-driver",
    deadline: new Date(Date.now() + 600_000).toISOString()
  }
})

const results: { runtime: string; exit: number | null; sessions: string }[] = []
let interrupted = false

const interrupt = () => {
  interrupted = true
}

process.once("SIGTERM", interrupt)
process.once("SIGINT", interrupt)

try {
  const connection = await resource.start(() => interrupted)
  const id = resource.id
  assert(id)

  const admin = (sql: string) =>
    execFileSync(
      "docker",
      ["exec", id, "psql", "-XAt", "-v", "ON_ERROR_STOP=1", "-U", "postgres", "-d", "postgres", "-c", sql],
      { encoding: "utf8", timeout: 15_000 }
    ).trim()

  for (const runtime of ["node", "bun", "workerd"]) {
    assert(!interrupted)
    admin(`CREATE DATABASE ${runtime}`)

    admin(
      `ALTER DATABASE ${runtime} SET statement_timeout=5000; ALTER DATABASE ${runtime} SET lock_timeout=3000; ALTER DATABASE ${runtime} SET idle_in_transaction_session_timeout=7000`
    )

    const url = new URL(connection.url)
    url.pathname = `/${runtime}`
    const host = runtime === "workerd"

    const result = spawnSync(
      host ? "node" : runtime,
      [host ? "Workerd.ts" : `compiled/${suite}/Runtime.mjs`],
      {
        cwd: driver,
        encoding: "utf8",
        timeout: 90_000,
        killSignal: "SIGKILL",
        env: {
          PATH: process.env.PATH,
          HOME: driver,
          PROBE_URL: url.href,
          DRIVER_VERSION: Snapshot.drizzleVersion
        }
      }
    )

    const log = connection.redact((result.stdout ?? "") + (result.stderr ?? ""))
    fs.writeFileSync(join(evidence, `${runtime}.log`), log)
    const sessions = admin(`select count(*) from pg_stat_activity where datname='${runtime}'`)
    results.push({ runtime, exit: result.status, sessions })
    console.log(`${runtime}: exit=${result.status}, sessions=${sessions}\n${log}`)
  }

  assert(!interrupted && results.every((result) => result.exit === 0 && result.sessions === "0"))
} finally {
  resource.remove()
  process.removeListener("SIGTERM", interrupt)
  process.removeListener("SIGINT", interrupt)

  fs.writeFileSync(
    join(evidence, "receipt.json"),
    JSON.stringify(
      {
        sha256,
        graph,
        diagnostics,
        results,
        containerRemoved: true,
        privateConfigRemoved: resource.privateConfigRemoved
      },
      null,
      2
    )
  )
}
