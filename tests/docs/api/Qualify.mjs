/**
 * Run: node tests/docs/api/Qualify.mjs (Node 24.15.0, Bun 1.4.2, frozen root install).
 * Extracts the actual JSDoc snippets; checks strict source/current packed types
 * and executable constructor/codec/empty-store portions. The parameterized join
 * example is typechecked only; PostgreSQL qualification uses separate gates.
 * Scratch consumers and receipt.json stay under ignored .toolchain/api-docs.
 * Optional one-time proof: append --comment-only-base <commit>. The default
 * qualification needs no historical Git objects; an explicitly requested base
 * must exist and have identical non-comment source tokens.
 */
import { checkPeer } from "../../qualification/DrizzleSnapshot.mjs"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync
} from "node:fs"
import { join, relative, resolve } from "node:path"
import * as ts from "typescript/unstable/ast"
import { publicModules } from "../../../scripts/SourceExports.mjs"

const root = resolve(import.meta.dirname, "../../..")
const args = process.argv.slice(2)
assert(
  args.length === 0 ||
    (args.length === 2 && args[0] === "--comment-only-base" && args[1]),
  "Usage: node tests/docs/api/Qualify.mjs [--comment-only-base <commit>]"
)
const base = args[1] ?? null
const evidence = join(root, ".toolchain/api-docs")
mkdirSync(evidence, { recursive: true })
// A same-version local tarball can change during redesign. Never let npm reuse
// an earlier consumer's package-lock/node_modules for a different artifact.
const work = mkdtempSync(join(evidence, "run-"))
const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"))
const modules = publicModules(manifest)
const modulesByName = new Map(modules.map((entry) => [entry.name, entry]))
const examples = []
const inventory = []
const sourceHashes = {}
const run = (command, args, cwd = root) =>
  execFileSync(command, args, {
    cwd,
    timeout: 60000,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"]
  })
const tokens = (source) => {
  const scanner = ts.createScanner(true, ts.LanguageVariant.Standard, source)
  const result = []
  const templates = []
  for (
    let token = scanner.scan();
    token !== ts.SyntaxKind.EndOfFile;
    token = scanner.scan()
  ) {
    if (token === ts.SyntaxKind.TemplateHead) {
      templates.push(0)
    } else if (templates.length > 0 && token === ts.SyntaxKind.OpenBraceToken) {
      templates[templates.length - 1]++
    } else if (templates.length > 0 && token === ts.SyntaxKind.CloseBraceToken) {
      if (templates.at(-1) === 0) {
        token = scanner.reScanTemplateToken(false)
        if (token === ts.SyntaxKind.TemplateTail) {
          templates.pop()
        }
      } else {
        templates[templates.length - 1]--
      }
    }
    result.push(scanner.getTokenText())
  }
  return result
}

for (const module of modules) {
  const { subpath, name } = module
  const filename = module.source
  const source = readFileSync(join(root, filename), "utf8")
  if (base !== null) {
    const original = run("git", ["show", `${base}:${filename}`])
    assert.deepEqual(
      tokens(source),
      tokens(original),
      `Non-comment source change: ${filename}`
    )
  }
  sourceHashes[filename] = createHash("sha256").update(source).digest("hex")
  const symbols = []
  for (const declaration of source.matchAll(
    /^export (?:const|class|interface|type|function) (\w+)/gm
  )) {
    const symbol = declaration[1]
    if (symbols.includes(symbol) && declaration[0].startsWith("export function")) {
      continue
    }
    const prefix = source.slice(0, declaration.index)
    assert(
      /\/\*\*(?:(?!\/\*\*|\*\/)[\s\S])*\*\/\s*$/.test(prefix),
      `${filename}:${symbol} lacks public JSDoc`
    )
    symbols.push(symbol)
  }
  if (name === "JobPayload") {
    symbols.push("protected")
  }
  if (name === "JobWorker") {
    symbols.push("DrainResult")
  }
  if (name === "JobWorker") {
    symbols.push(
      "JobWorkerConfigurationError",
      "JobWorkerNotReady",
      "JobWorkerUnavailable"
    )
  }
  inventory.push({ subpath, filename, symbols })
  for (const comment of source.matchAll(/\/\*\*[\s\S]*?\*\//g)) {
    if (!comment[0].includes("@example")) {
      continue
    }
    const body = comment[0].replace(/^\s*\* ?/gm, "")
    for (const match of body.matchAll(/```ts\n([\s\S]*?)```/g)) {
      examples.push({ name: `${name}.ts`, code: match[1] })
    }
  }
}
assert(examples.length === 8, "Expected the public constructor/codec/runtime examples")
const compilerOptions = {
  target: "ES2022",
  module: "NodeNext",
  moduleResolution: "NodeNext",
  strict: true,
  exactOptionalPropertyTypes: true,
  noUncheckedIndexedAccess: true,
  verbatimModuleSyntax: true,
  skipLibCheck: false,
  noEmit: true,
  allowImportingTsExtensions: true,
  types: ["node"]
}
const checks = `
import assert from "node:assert/strict"
import { Duration, Effect } from "effect"
import * as Definition from "./Job.ts"
import * as Producer from "./JobProducer.ts"
import * as Policy from "./JobPolicy.ts"
import * as Runtime from "./JobWorker.ts"
import * as Storage from "./PostgreSqlSchema.ts"
import * as Payload from "./JobPayload.ts"
import * as Codec from "./JobPayloadCodec.ts"
import { ClaimResult, ClaimReconciliation, FinalizationResult, FinalizationReconciliation } from "effect-jobs/JobStore"
import type { JobStoreService } from "effect-jobs/JobStore"
const definition = await Effect.runPromise(Definition.definition)
assert.equal(definition.name, "invoice.generate")
assert.deepEqual(Object.keys(definition).sort(), ["name", "payload", "version"])
const producer = await Effect.runPromise(Producer.setup)
assert.equal(producer.operation, "invoice.create")
assert.equal(producer.slots.generate.job.name, "invoice.generate")
const resolvedPolicy = await Effect.runPromise(Policy.policy)
assert.equal(resolvedPolicy.retrySchedule.delayMillis, 1000)
assert.equal(resolvedPolicy.retrySchedule._tag, "BackoffV1")
assert.equal(resolvedPolicy.maxFinalizedAttempts, 5)
assert.equal(resolvedPolicy.completedRetention._tag, "Duration")
assert(Storage.ddl.includes('CREATE TABLE "app_jobs"."jobs"'))
assert(Payload.protectedValue)
assert.deepEqual(await Effect.runPromise(Codec.roundTrip), { amount: 1.5 })
let claims = 0
const unused = () => Effect.die("empty-store example must not execute/finalize")
const store: JobStoreService = {
  claim: () => Effect.sync(() => { claims++; return ClaimResult.Empty() }),
  reconcileClaim: () => Effect.succeed(ClaimReconciliation.NotOwned()),
  release: () => Effect.succeed(FinalizationResult.Applied()),
  finalize: unused,
  reconcileFinalization: () => Effect.succeed(FinalizationReconciliation.OwnershipLost()),
  recoverExpired: () => Effect.succeed(0)
}
assert.equal(claims, 0)
assert.deepEqual(await Effect.runPromise(Runtime.runOnce({ store, operationResponseBudget: Duration.millis(100) })), { _tag: "Idle", claimed: 0, recovered: 0 })
assert.equal(claims, 1)
console.log("JSDoc constructor/codec/finite empty-store drain examples PASS")
`
// Fixed extraction order makes checks fail visibly if the example inventory changes.
assert.deepEqual(examples.map((example) => example.name).sort(), [
  "Job.ts",
  "JobPayload.ts",
  "JobPayloadCodec.ts",
  "JobPolicy.ts",
  "JobProducer.ts",
  "JobWorker.ts",
  "PostgreSqlJobs.ts",
  "PostgreSqlSchema.ts"
])
const exportedNames = {
  Job: "definition",
  JobProducer: "setup",
  JobPolicy: "policy",
  JobWorker: "runOnce",
  PostgreSqlSchema: "ddl",
  JobPayload: "protectedValue",
  JobPayloadCodec: "roundTrip",
  PostgreSqlJobs: "enqueueInside"
}
const prepare = (directory, source, built = false) => {
  mkdirSync(directory, { recursive: true })
  const rewriteSourceImports = (code) =>
    code.replace(/"effect-jobs\/([^"/]+)"/g, (_match, name) => {
      const module = modulesByName.get(name)
      assert(module, `Unknown public module: ${name}`)
      return JSON.stringify(
        relative(directory, join(root, built ? module.import : module.source))
      )
    })
  for (const example of examples) {
    const binding = exportedNames[example.name.slice(0, -3)]
    let code = example.code.replace(
      new RegExp(`const ${binding}\\b`),
      `export const ${binding}`
    )
    if (source) {
      code = rewriteSourceImports(code)
    }
    writeFileSync(join(directory, example.name), code)
  }
  writeFileSync(
    join(directory, "check.ts"),
    source ? rewriteSourceImports(checks) : checks
  )
  writeFileSync(
    join(directory, "tsconfig.json"),
    JSON.stringify({ compilerOptions, include: ["*.ts"] }, null, 2)
  )
}
const source = join(work, "source")
prepare(source, true)
writeFileSync(join(source, "package.json"), '{"type":"module","private":true}')
run("node", [
  join(root, "node_modules/typescript/bin/tsc"),
  "-p",
  join(source, "tsconfig.json")
])
run("bun", ["check.ts"], source)
run("bun", ["run", "build"])
const built = join(work, "built")
prepare(built, true, true)
writeFileSync(join(built, "package.json"), '{"type":"module","private":true}')
run("node", ["check.ts"], built)
if (!process.env.EFFECT_JOBS_ARCHIVE) {
  run("npm", ["pack", "--ignore-scripts", "--pack-destination", work])
}
const installed = join(work, "packed")
process.once("exit", () =>
  rmSync(join(installed, "node_modules"), { recursive: true, force: true })
)
prepare(installed, false)
writeFileSync(
  join(installed, "package.json"),
  JSON.stringify(
    {
      type: "module",
      private: true,
      dependencies: {
        "effect-jobs": `file:${process.env.EFFECT_JOBS_ARCHIVE ?? join(work, `effect-jobs-${manifest.version}.tgz`)}`,
        effect: "4.1.3",
        typescript: "7.0.2",
        "@types/node": "26.4.1"
      }
    },
    null,
    2
  )
)
run("npm", ["install", "--ignore-scripts", "--no-audit", "--no-fund"], installed)
const packedManifest = JSON.parse(
  readFileSync(join(installed, "node_modules/effect-jobs/package.json"), "utf8")
)
assert.equal(packedManifest.version, manifest.version)
assert.equal(packedManifest.peerDependencies.effect, "4.1.3")
checkPeer(packedManifest)
assert(
  !readdirSync(join(installed, "node_modules")).includes("drizzle-orm"),
  "Core examples must retain absent optional peer"
)
run("node", ["node_modules/typescript/bin/tsc", "-p", "tsconfig.json"], installed)
for (const runtime of ["node", "bun"]) {
  run(runtime, ["check.ts"], installed)
}
const receipt = {
  directory: work,
  base,
  inventory,
  sourceHashes,
  examples: examples.map(({ name }) => name),
  commentOnlySource:
    base === null ? "NotTested (no baseline requested)" : "PASS token equality",
  sourceTypes: "PASS skipLibCheck:false",
  sourceRuntime: "PASS Node+Bun",
  packedTypes: "PASS skipLibCheck:false",
  packedRuntime: "PASS Node+Bun",
  packedVersion: packedManifest.version,
  effectVersion: packedManifest.peerDependencies.effect,
  optionalDrizzle: "ABSENT for core examples",
  limitations:
    "Empty test store proves finite drain/composition only; no PostgreSQL atomicity or handler delivery qualification. Drizzle upstream declarations remain separately limited."
}
writeFileSync(join(work, "receipt.json"), JSON.stringify(receipt, null, 2) + "\n")
writeFileSync(join(evidence, "receipt.json"), JSON.stringify(receipt, null, 2) + "\n")
console.log(
  `${examples.length} extracted JSDoc examples: source and current packed strict types, Node/Bun runtime PASS; ${inventory.length} subpaths inventoried`
)
