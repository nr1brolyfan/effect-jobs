import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync
} from "node:fs"
import { join, resolve } from "node:path"
import { installedConsumer } from "../../../../scripts/InstalledConsumer.ts"
import { publicModules } from "../../../../scripts/SourceExports.ts"
import { drizzleSource } from "../../../../tests/qualification/DrizzleSnapshot.ts"
import { commands } from "../ExampleQualification.ts"
// Finite source+current-packed qualification. No private env files or provider keys.

const root = resolve(import.meta.dirname, "../../../..")
const sources = join(root, "apps/website/examples/docs")
const scratch = join(root, ".toolchain/docs-reference")
mkdirSync(scratch, { recursive: true })
const work = mkdtempSync(join(scratch, "run-"))
const { run, results, postgres } = commands(work, 120_000, 8 * 1024 * 1024)

const hash = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex")

const sourceHashes = Object.fromEntries(
  readdirSync(sources)
    .filter((file) => file.endsWith(".ts"))
    .sort()
    .map((file) => [file, hash(readFileSync(join(sources, file)))])
)

assert.deepEqual(Object.keys(sourceHashes), [
  "BillingWorker.ts",
  "CampaignDelivery.ts",
  "DrizzleReportRequest.ts",
  "Migrations.ts",
  "NodeReportFiles.ts",
  "PostgreSqlReports.ts",
  "ReceiptJob.ts",
  "ReceiptValidation.ts",
  "Repeats.ts",
  "ReportOperators.ts",
  "ReportWorkflow.ts",
  "RunReports.ts",
  "StockFlow.ts"
])

const receipt: {
  sourceHashes: Record<string, string>
  results: typeof results
  limitations: string
  node?: string
  qualificationHashes?: Record<string, string>
  archiveSha256?: string
  postgresImage?: string
  status: "PASS" | "FAIL" | "STALE"
  sourceUnchanged?: boolean
} = {
  node: process.version,
  sourceHashes,
  qualificationHashes: Object.fromEntries(
    readdirSync(import.meta.dirname)
      .sort()
      .map((file) => [file, hash(readFileSync(join(import.meta.dirname, file)))])
  ),
  results,
  status: "FAIL",
  limitations:
    "Local synthetic reports; no provider or cloud delivery. Real-PG tests prove the listed cases, not crash/network-loss durability. Core strict declarations use skipLibCheck:false; native PG uses approved dependency skipLibCheck:true. No Drizzle declaration-C PASS is claimed."
}

const failures: unknown[] = []

try {
  assert.equal(process.version, "v24.15.0")
  assert.equal(run("bun-version", "bun", ["--version"]), "1.4.2")
  run("reference", "node", ["apps/website/tests/docs-reference/Reference.ts", "--check"])
  run("snippets", "bun", ["run", "check:docs:snippets"])
  const suppliedArchive = process.env.EFFECT_JOBS_ARCHIVE

  if (!suppliedArchive) {
    run("build", "bun", ["run", "build"])
    run("pack", "npm", ["pack", "--ignore-scripts", "--pack-destination", work])
  }

  const archive = suppliedArchive
    ? resolve(suppliedArchive)
    : join(
        work,
        readdirSync(work).find((file) => file.endsWith(".tgz"))!
      )

  assert(statSync(archive).isFile(), "Qualification requires a package archive file")
  receipt.archiveSha256 = hash(readFileSync(archive))
  using fixture = installedConsumer("docs-reference", work)
  const consumer = fixture.directory

  writeFileSync(
    join(consumer, "package.json"),
    JSON.stringify(
      {
        private: true,
        type: "module",
        dependencies: {
          "effect-jobs": `file:${archive}`,
          effect: "4.1.3",
          "drizzle-orm": drizzleSource,
          "@effect/sql-pg": "4.1.3",
          "@effect/platform-node": "4.1.3",
          "@effect/platform-node-shared": "4.1.3",
          typescript: "7.0.2",
          "@types/node": "26.4.1"
        }
      },
      null,
      2
    )
  )

  run("install", "npm", ["install", "--ignore-scripts", "--no-audit", "--no-fund"], consumer)
  run("peers", "npm", ["ls", "--all"], consumer)

  for (const name of Object.keys(sourceHashes)) {
    copyFileSync(join(sources, name), join(consumer, name))
    copyFileSync(join(sources, name), join(work, name))
  }

  copyFileSync(join(import.meta.dirname, "Negative.ts.txt"), join(consumer, "Negative.ts"))
  copyFileSync(join(import.meta.dirname, "Negative.ts.txt"), join(work, "Negative.ts"))

  const options = {
    target: "ES2022",
    module: "NodeNext",
    moduleResolution: "NodeNext",
    strict: true,
    exactOptionalPropertyTypes: true,
    noUncheckedIndexedAccess: true,
    verbatimModuleSyntax: true,
    skipLibCheck: true,
    outDir: "compiled",
    types: ["node"]
  }

  writeFileSync(
    join(consumer, "tsconfig.json"),
    JSON.stringify({ compilerOptions: options, include: ["*.ts"] })
  )

  const sourceOptions = {
    ...options,
    rootDir: root,
    noEmit: true,
    paths: {
      "drizzle-orm": [join(root, "node_modules/drizzle-orm/index.d.ts")],
      "drizzle-orm/*": [join(root, "node_modules/drizzle-orm/*/index.d.ts")],
      ...Object.fromEntries(
        publicModules(JSON.parse(readFileSync(join(root, "package.json"), "utf8"))).map((module) => [
          module.subpath === "." ? "effect-jobs" : `effect-jobs/${module.name}`,
          [join(root, module.source)]
        ])
      )
    }
  }

  writeFileSync(
    join(work, "tsconfig.source.json"),
    JSON.stringify({ compilerOptions: sourceOptions, include: ["*.ts"] })
  )

  writeFileSync(
    join(consumer, "tsconfig.core.json"),
    JSON.stringify({
      compilerOptions: { ...options, noEmit: true, skipLibCheck: false },
      include: ["ReportWorkflow.ts", "NodeReportFiles.ts", "Migrations.ts", "Negative.ts"]
    })
  )

  run("source-types", "node", ["node_modules/typescript/bin/tsc", "-p", join(work, "tsconfig.source.json")])
  run("packed-types", "node", ["node_modules/typescript/bin/tsc", "-p", "tsconfig.json"], consumer)
  run("core-strict", "node", ["node_modules/typescript/bin/tsc", "-p", "tsconfig.core.json"], consumer)

  // Fixtures resolve canonical source during repository lint. Relocate only their
  // example imports to the exact JavaScript emitted by the strict packed compile.
  for (const file of [
    "Runtime.ts",
    "PostgreSqlRuntime.ts",
    "DrizzlePrototypePostgreSql.ts",
    "DrizzlePrototypeRuntime.ts"
  ]) {
    const source = readFileSync(join(import.meta.dirname, file), "utf8")
    writeFileSync(join(consumer, file), source.replaceAll('"../../examples/docs/', '"./compiled/'))
  }

  for (const runtime of ["node", "bun"]) {
    run(`runtime-${runtime}`, runtime, ["Runtime.ts"], consumer)
    run(`drizzle-runtime-${runtime}`, runtime, ["DrizzlePrototypeRuntime.ts"], consumer)
  }

  for (const runtime of ["node", "bun"]) {
    receipt.postgresImage = await postgres(`postgresql-${runtime}`, runtime, "PostgreSqlRuntime.ts", consumer)
    await postgres(`prototype-postgresql-${runtime}`, runtime, "DrizzlePrototypePostgreSql.ts", consumer)
  }
} catch (error) {
  failures.push(error)
}

try {
  receipt.sourceUnchanged = Object.entries(sourceHashes).every(
    ([file, sha]) => hash(readFileSync(join(sources, file))) === sha
  )

  assert(receipt.sourceUnchanged, "Canonical examples changed during qualification")
} catch (error) {
  failures.push(error)
}

receipt.status = receipt.sourceUnchanged === false ? "STALE" : failures.length === 0 ? "PASS" : "FAIL"

try {
  writeFileSync(join(work, "receipt.json"), JSON.stringify(receipt, null, 2) + "\n")
  console.log(`Evidence: ${work}`)
} catch (error) {
  failures.push(error)
}

if (failures.length > 0) {
  throw new AggregateError(failures, `Docs qualification failed; evidence: ${work}`)
}
