import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync
} from "node:fs"
import { join, resolve } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import pg from "pg"
import { publicModules } from "../../../../scripts/SourceExports.mjs"
import { drizzleSource } from "../../../../tests/qualification/DrizzleSnapshot.mjs"
// Finite source+current-packed qualification. No private env files or provider keys.

const root = resolve(import.meta.dirname, "../../../..")
const sources = join(root, "apps/website/examples/docs")
const scratch = join(root, ".toolchain/docs-reference")
mkdirSync(scratch, { recursive: true })
const work = mkdtempSync(join(scratch, "run-"))
const results: Array<{ name: string; status: number | null; error?: string }> = []

const run = (name: string, command: string, args: string[], cwd = root, env: NodeJS.ProcessEnv = {}) => {
  const result = spawnSync(command, args, {
    cwd,
    env: { ...process.env, ...env },
    encoding: "utf8",
    timeout: 120_000,
    maxBuffer: 8 * 1024 * 1024
  })

  results.push({
    name,
    status: result.status,
    ...(result.error ? { error: result.error.message } : {})
  })

  writeFileSync(join(work, `${name}.log`), (result.stdout ?? "") + (result.stderr ?? ""))

  if (result.error) {
    throw new Error(`${name} could not complete; see ${join(work, `${name}.log`)}`, {
      cause: result.error
    })
  }

  assert.equal(result.status, 0, `${name} failed; see ${join(work, `${name}.log`)}`)
  console.log(`${name} PASS`)

  return result.stdout.trim()
}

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
  "RunReports.ts"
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

let container: string | undefined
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
  const consumer = join(work, "consumer")
  process.once("exit", () => rmSync(join(consumer, "node_modules"), { recursive: true, force: true }))
  mkdirSync(consumer)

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
  }

  copyFileSync(join(import.meta.dirname, "Negative.ts.txt"), join(consumer, "Negative.ts"))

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
    join(consumer, "tsconfig.source.json"),
    JSON.stringify({ compilerOptions: sourceOptions, include: ["*.ts"] })
  )

  writeFileSync(
    join(consumer, "tsconfig.core.json"),
    JSON.stringify({
      compilerOptions: { ...options, noEmit: true, skipLibCheck: false },
      include: ["ReportWorkflow.ts", "NodeReportFiles.ts", "Migrations.ts", "Negative.ts"]
    })
  )

  run("source-types", "node", ["node_modules/typescript/bin/tsc", "-p", "tsconfig.source.json"], consumer)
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
    const fixture = readFileSync(join(import.meta.dirname, file), "utf8")
    writeFileSync(join(consumer, file), fixture.replaceAll('"../../examples/docs/', '"./compiled/'))
  }

  for (const runtime of ["node", "bun"]) {
    run(`runtime-${runtime}`, runtime, ["Runtime.ts"], consumer)
    run(`drizzle-runtime-${runtime}`, runtime, ["DrizzlePrototypeRuntime.ts"], consumer)
  }

  // This gate owns only this exact container; never touches existing databases.
  const startDatabase = async () => {
    container = run("pg-start", "docker", [
      "run",
      "--rm",
      "-d",
      "--label",
      "project=52ccc13e-4995-4a3f-be37-6f4cf6bebe3e",
      "--label",
      "issue=UPVE-2612",
      "--label",
      "owner=docs-reference-qualification",
      "-e",
      "POSTGRES_HOST_AUTH_METHOD=trust",
      "-p",
      "127.0.0.1::5432",
      "postgres:17"
    ])

    assert.match(container, /^[a-f0-9]{64}$/)
    receipt.postgresImage = run("pg-image", "docker", ["inspect", "--format", "{{.Image}}", container])
    const binding = run("pg-port", "docker", ["port", container, "5432/tcp"])
    const port = /^127\.0\.0\.1:(\d+)$/.exec(binding)?.[1]
    assert(port && Number(port) > 0 && Number(port) <= 65535, "Expected one loopback PostgreSQL port")
    // The consumer uses Docker's host port. Readiness inside the container
    // alone does not establish that the published endpoint accepts queries.
    const deadline = Date.now() + 30_000

    while (true) {
      const client = new pg.Client({
        host: "127.0.0.1",
        port: Number(port),
        user: "postgres",
        database: "postgres",
        connectionTimeoutMillis: 1000,
        query_timeout: 1000
      })

      try {
        await client.connect()
        await client.query("SELECT 1")

        return port
      } catch (error) {
        if (Date.now() >= deadline) {
          throw error
        }
      } finally {
        await client.end()
      }

      await delay(100)
    }
  }

  let port = await startDatabase()

  for (const runtime of ["node", "bun"]) {
    if (runtime === "bun") {
      run("pg-node-stop", "docker", ["stop", container!])
      container = undefined
      port = await startDatabase()
    }

    run(`postgresql-${runtime}`, runtime, ["PostgreSqlRuntime.ts"], consumer, {
      DOCS_TEST_PG_PORT: port
    })

    run(`pg-report-stop-${runtime}`, "docker", ["stop", container!])
    container = undefined
    port = await startDatabase()

    run(`prototype-postgresql-${runtime}`, runtime, ["DrizzlePrototypePostgreSql.ts"], consumer, {
      DOCS_TEST_PG_PORT: port
    })
  }
} catch (error) {
  failures.push(error)
}

if (container) {
  try {
    run("pg-stop", "docker", ["stop", container])
  } catch (error) {
    failures.push(error)
  }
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
