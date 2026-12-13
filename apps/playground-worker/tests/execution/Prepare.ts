// Independent consumer FFI. All processes have finite deadlines; no app manifest changes.
import { createHash } from "node:crypto"
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import * as Drizzle from "../../../../tests/qualification/DrizzleSnapshot.ts"
import worker from "../../package.json" with { type: "json" }
import * as Inputs from "../qualification/FrozenInputs.ts"
import { prepare } from "../qualification/PackedApplication.ts"

const root = resolve(import.meta.dirname, "../../../..")
const evidence = resolve(process.env.EXECUTOR_EVIDENCE ?? join(root, ".toolchain/executor-evidence"))
mkdirSync(evidence, { recursive: true })

const inputPaths = [
  "apps/playground-worker/src",
  "apps/playground-worker/package.json",
  "apps/playground-worker/tests/execution",
  "apps/playground-worker/tests/cloudflare",
  "apps/playground-worker/tests/qualification",
  "tests/qualification/DrizzleSnapshot.ts",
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
const consumer = mkdtempSync(join(tmpdir(), "effect-jobs-executor-"))

try {
  writeFileSync(join(evidence, "consumer-location.json"), JSON.stringify({ consumer }))

  const { archive, run } = prepare(consumer, evidence, {
    "@effect/sql-pg": worker.dependencies["@effect/sql-pg"],
    "drizzle-orm": Drizzle.drizzleSource,
    "@types/pg": worker.devDependencies["@types/pg"],
    esbuild: worker.devDependencies.esbuild,
    pg: worker.devDependencies.pg,
    miniflare: worker.devDependencies.miniflare
  })

  const resolvedGraph = Drizzle.checkInstalledGraph(consumer, {
    "@effect/sql-pg": worker.dependencies["@effect/sql-pg"],
    pg: worker.devDependencies.pg
  })

  // Copy actual transitive application modules with their original relative topology.
  for (const path of ["apps/playground-worker/src", "packages/playground-contracts/src/LiveProtocol.ts"]) {
    cpSync(join(root, path), join(consumer, path), { recursive: true })
  }

  for (const name of ["Probe.mjs", "Worker.mjs", "Harness.mjs"]) {
    cpSync(
      join(
        root,
        "apps/playground-worker/tests/execution",
        name === "Probe.mjs" && process.env.EXECUTOR_FOCUSED === "1" ? "AffectedProbe.mjs" : name
      ),
      join(consumer, name)
    )

    const target = join(consumer, name)

    writeFileSync(
      target,
      readFileSync(target, "utf8").replaceAll("../../src/", "./dist/playground-worker/src/")
    )
  }

  writeFileSync(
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

  run(
    "worker-bundle",
    "node_modules/.bin/esbuild",
    [
      "Worker.mjs",
      "--bundle",
      "--platform=node",
      "--format=esm",
      "--external:cloudflare:*",
      "--external:node:*",
      "--outfile=Worker.js"
    ],
    consumer
  )

  for (const name of ["RealPgProbe.mjs", "RealPgWorker.mjs", "RealPgHarness.mjs"]) {
    writeFileSync(
      join(consumer, name),
      readFileSync(join(root, "apps/playground-worker/tests/cloudflare", name), "utf8").replaceAll(
        "../../src/",
        "./dist/playground-worker/src/"
      )
    )
  }

  run(
    "real-pg-worker-bundle",
    "node_modules/.bin/esbuild",
    [
      "RealPgWorker.mjs",
      "--bundle",
      "--platform=node",
      "--format=esm",
      "--external:cloudflare:*",
      "--external:node:*",
      "--outfile=RealPgWorker.js"
    ],
    consumer
  )

  Inputs.assertFrozen(frozen, Inputs.freezeInputs(root, inputPaths))

  const hash = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex")

  writeFileSync(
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
        realPgWorkerSha256: hash(join(consumer, "RealPgWorker.js")),
        node: process.version,
        bun: run("bun-version", "bun", ["--version"]).trim(),
        workerd: run("workerd-version", "node_modules/.bin/workerd", ["--version"], consumer).trim()
      },
      null,
      2
    ) + "\n"
  )

  console.log(JSON.stringify({ consumer, prepared: true }))
} catch (error) {
  rmSync(consumer, { recursive: true, force: true })
  writeFileSync(join(evidence, "prepare-cleanup.json"), JSON.stringify({ consumer, removed: true }))
  throw error
}
