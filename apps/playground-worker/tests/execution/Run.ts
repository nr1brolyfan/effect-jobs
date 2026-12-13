// Independent consumer FFI. All processes have finite deadlines; no app manifest changes.
import { createHash } from "node:crypto"
import * as fs from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import * as Drizzle from "../../../../tests/qualification/DrizzleSnapshot.ts"
import worker from "../../package.json" with { type: "json" }
import * as Inputs from "../qualification/FrozenInputs.ts"
import { prepare } from "../qualification/PackedApplication.ts"
import { qualify } from "./RunOwnedPg.ts"

const root = resolve(import.meta.dirname, "../../../..")
const directory = join(root, ".toolchain/executor-evidence")
fs.mkdirSync(directory, { recursive: true })

const evidence = process.env.EXECUTOR_EVIDENCE
  ? resolve(process.env.EXECUTOR_EVIDENCE)
  : fs.mkdtempSync(join(directory, "run-"))

fs.mkdirSync(evidence, { recursive: true })

const inputPaths = [
  "apps/playground-worker/src",
  "apps/playground-worker/package.json",
  "apps/playground-worker/tests/execution",
  "apps/playground-worker/tests/cloudflare",
  "apps/playground-worker/tests/qualification",
  "tests/qualification/DrizzleSnapshot.ts",
  "tests/qualification/DisposablePostgres.ts",
  "packages/playground-contracts",
  "src",
  "scripts",
  "package.json",
  "bun.lock",
  "tsconfig.build.json",
  "tsconfig.playground.json"
]

const frozen = Inputs.freezeInputs(root, inputPaths)
const negativeControls = Inputs.mutationControls(root)
const consumer = fs.mkdtempSync(join(tmpdir(), "effect-jobs-executor-"))

try {
  fs.writeFileSync(join(evidence, "consumer-location.json"), JSON.stringify({ consumer }), { flag: "wx" })

  const { archive, run } = prepare(consumer, evidence, {
    "@effect/sql-pg": worker.dependencies["@effect/sql-pg"],
    "drizzle-orm": Drizzle.drizzleSource,
    "@types/pg": worker.devDependencies["@types/pg"],
    "@cloudflare/workers-types": worker.devDependencies["@cloudflare/workers-types"],
    esbuild: worker.devDependencies.esbuild,
    pg: worker.devDependencies.pg,
    miniflare: worker.devDependencies.miniflare
  })

  const resolvedGraph = Drizzle.checkInstalledGraph(consumer, {
    "@effect/sql-pg": worker.dependencies["@effect/sql-pg"],
    pg: worker.devDependencies.pg
  })

  // Copy actual transitive application modules with their original relative topology.
  const tests = "apps/playground-worker/tests"

  for (const path of [
    "apps/playground-worker/src",
    "packages/playground-contracts/src/LiveProtocol.ts",
    `${tests}/execution/Probe.ts`,
    `${tests}/execution/Worker.ts`,
    `${tests}/cloudflare/CloudflareModule.d.ts`,
    `${tests}/cloudflare/RealPgProbe.ts`
  ]) {
    fs.cpSync(join(root, path), join(consumer, path), { recursive: true })
  }

  fs.writeFileSync(
    join(consumer, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        target: "ES2022",
        lib: ["ES2022", "DOM", "ESNext.Disposable"],
        module: "NodeNext",
        moduleResolution: "NodeNext",
        strict: true,
        exactOptionalPropertyTypes: true,
        noUncheckedIndexedAccess: true,
        verbatimModuleSyntax: true,
        skipLibCheck: false,
        types: ["node"],
        rootDir: "apps",
        outDir: "dist",
        declaration: true
      },
      include: [
        `${tests}/**/*.ts`,
        "apps/playground-worker/src/persistence/MigrationRegistry.ts",
        // The probe owns its Durable Object; the Alchemy registrar is checked with the app.
        "apps/playground-worker/src/cloudflare/Configuration.ts",
        "apps/playground-worker/src/cloudflare/WakeCycle.ts",
        ...["execution", "scenarios", "providers", "persistence/authority", "persistence/commands"].map(
          (directory) => `apps/playground-worker/src/${directory}/**/*.ts`
        )
      ]
    })
  )

  run("strict-types", "node", ["node_modules/typescript/bin/tsc", "-p", "tsconfig.json"], consumer)

  // Miniflare's published declarations reference private build modules. The host
  // is checked in the workspace; only its JS joins the strict consumer graph.
  run(
    "host",
    "node_modules/.bin/esbuild",
    [
      join(import.meta.dirname, "Harness.ts"),
      "--format=esm",
      "--outfile=dist/playground-worker/tests/execution/Harness.js"
    ],
    consumer
  )

  run(
    "worker-bundle",
    "node_modules/.bin/esbuild",
    [
      "dist/playground-worker/tests/execution/Worker.js",
      "--bundle",
      "--platform=node",
      "--format=esm",
      "--external:cloudflare:*",
      "--external:node:*",
      "--outfile=Worker.js"
    ],
    consumer
  )

  Inputs.assertFrozen(frozen, Inputs.freezeInputs(root, inputPaths))

  const hash = (path: string) => createHash("sha256").update(fs.readFileSync(path)).digest("hex")

  fs.writeFileSync(
    join(evidence, "prepared.json"),
    JSON.stringify(
      {
        consumer,
        resolvedGraph,
        archiveSha256: hash(archive),
        startHead: run("head", "git", ["rev-parse", "HEAD"]).trim(),
        provenance: frozen,
        negativeControls,
        consumerLockSha256: hash(join(consumer, "package-lock.json")),
        workerSha256: hash(join(consumer, "Worker.js")),
        harnessSha256: hash(join(consumer, "dist/playground-worker/tests/execution/Harness.js")),
        node: process.version,
        bun: run("bun-version", "bun", ["--version"]).trim(),
        workerd: run("workerd-version", "node_modules/.bin/workerd", ["--version"], consumer).trim()
      },
      null,
      2
    ) + "\n"
  )

  await qualify(consumer, evidence, hash(join(evidence, "prepared.json")))
  Inputs.assertFrozen(frozen, Inputs.freezeInputs(root, inputPaths))
} finally {
  fs.rmSync(consumer, { recursive: true, force: true })
  fs.writeFileSync(join(evidence, "consumer-cleanup.json"), JSON.stringify({ consumer, removed: true }))
  console.log(JSON.stringify({ evidence }))
}
