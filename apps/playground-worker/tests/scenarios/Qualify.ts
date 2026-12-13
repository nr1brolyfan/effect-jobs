// Finite filesystem/process FFI for an independent packed consumer; no PG or secrets.
import { createHash } from "node:crypto"
import * as fs from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import manifest from "../../../../package.json" with { type: "json" }
import * as Inputs from "../qualification/FrozenInputs.ts"
import { prepare } from "../qualification/PackedApplication.ts"

const root = resolve(import.meta.dirname, "../../../..")
const evidence = join(root, ".toolchain/scenarios")
fs.mkdirSync(evidence, { recursive: true })
const work = fs.mkdtempSync(join(evidence, "packed-"))
const consumer = fs.mkdtempSync(join(tmpdir(), "effect-jobs-scenarios-"))
const app = "apps/playground-worker"

const sources = [
  `${app}/src/scenarios`,
  `${app}/src/providers`,
  `${app}/src/OperationSpan.ts`,
  `${app}/src/persistence/authority/PrivateMode.ts`,
  `${app}/src/persistence/authority/Schema.ts`,
  `${app}/src/persistence/authority/CommandRows.ts`,
  `${app}/src/persistence/commands/Transactions.ts`,
  `${app}/tests/scenarios`,
  "tests/core/worker/CaptureTrace.ts"
]

const inputPaths = [
  ...sources,
  `${app}/tests/qualification`,
  "packages/playground-contracts",
  "src",
  "scripts",
  "package.json",
  "bun.lock",
  "tsconfig.build.json",
  "tsconfig.playground.json"
]

try {
  const frozen = Inputs.freezeInputs(root, inputPaths)
  const negativeControls = Inputs.mutationControls(root)
  fs.writeFileSync(join(work, "frozen-inputs.json"), JSON.stringify(frozen, null, 2))
  const { archive, run } = prepare(consumer, work, { vitest: manifest.devDependencies.vitest })

  for (const path of sources) {
    fs.cpSync(join(root, path), join(consumer, path), {
      recursive: true,
      filter: (file) => file !== import.meta.filename
    })
  }

  fs.writeFileSync(
    join(consumer, "tsconfig.json"),
    JSON.stringify(
      {
        compilerOptions: {
          target: "ES2022",
          lib: ["ES2022", "DOM", "ESNext.Disposable"],
          types: ["node"],
          module: "NodeNext",
          moduleResolution: "NodeNext",
          strict: true,
          exactOptionalPropertyTypes: true,
          noUncheckedIndexedAccess: true,
          verbatimModuleSyntax: true,
          skipLibCheck: false,
          declaration: true,
          rootDir: ".",
          outDir: "dist"
        },
        include: [`${app}/**/*.ts`]
      },
      null,
      2
    )
  )

  run("strict-types", "node", ["node_modules/typescript/bin/tsc", "-p", "tsconfig.json"], consumer)

  run(
    "tests",
    "node",
    ["node_modules/vitest/vitest.mjs", "run", "--exclude", "dist/**", `${app}/tests/scenarios`],
    consumer
  )

  for (const runtime of ["node", "bun"]) {
    run(`${runtime}-smoke`, runtime, [`dist/${app}/tests/scenarios/Smoke.js`], consumer)
  }

  run(
    "browser",
    "bun",
    [
      "build",
      `${app}/src/scenarios/Handlers.ts`,
      `${app}/src/scenarios/Plan.ts`,
      `${app}/src/providers/FakeProviderLayer.ts`,
      "--target=browser",
      "--outdir=browser"
    ],
    consumer
  )

  Inputs.assertFrozen(frozen, Inputs.freezeInputs(root, inputPaths))

  const receipt = {
    head: run("head", "git", ["rev-parse", "HEAD"]).trim(),
    provenance: frozen,
    negativeControls,
    archiveSha256: createHash("sha256").update(fs.readFileSync(archive)).digest("hex"),
    tools: {
      node: process.version,
      bun: run("bun-version", "bun", ["--version"]).trim(),
      npm: run("npm-version", "npm", ["--version"]).trim()
    },
    checks: [
      "packed dist byte equality",
      "independent strict declarations",
      "Node focused tests",
      "Node/Bun Web Crypto smoke",
      "browser bundle",
      "absent pg/drizzle peers"
    ],
    notTested: [
      "PostgreSQL",
      "workerd",
      "hosting",
      "durable ledger/key custody",
      "atomic app receipt/authority integration"
    ],
    consumer
  }

  fs.writeFileSync(join(work, "receipt.json"), JSON.stringify(receipt, null, 2) + "\n")

  console.log(
    JSON.stringify(
      {
        evidence: work,
        head: receipt.head,
        inputsSha256: frozen.inputsSha256,
        checks: receipt.checks,
        notTested: receipt.notTested
      },
      null,
      2
    )
  )
} finally {
  fs.rmSync(consumer, { recursive: true, force: true })
  fs.writeFileSync(join(work, "cleanup.json"), JSON.stringify({ consumer, removed: true }))
}
