import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { copyFileSync, readFileSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import * as Schema from "effect/Schema"
import manifest from "../../../package.json" with { type: "json" }
import { installedConsumer } from "../../../scripts/InstalledConsumer.ts"
import * as Snapshot from "../DrizzleSnapshot.ts"
import { readQualificationResource } from "../Resource.ts"

const root = fileURLToPath(new URL("../../../", import.meta.url))
assert.equal(process.version, "v24.15.0")
assert(process.env.D6_RESOURCE_DIRECTORY, "private PG resources required")
readQualificationResource(process.env.D6_RESOURCE_DIRECTORY)
assert(process.env.EFFECT_JOBS_ARCHIVE, "EFFECT_JOBS_ARCHIVE must name the immutable qualified tarball")
const archive = resolve(process.env.EFFECT_JOBS_ARCHIVE)
const sha256 = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex")
const archiveSha256 = sha256(archive)
using fixture = installedConsumer("drizzle-native")
const consumer = fixture.directory
console.log(`Native Drizzle receipts: ${fixture.evidence}`)

const run = (
  name: string,
  command: string,
  args: readonly string[],
  extra: NodeJS.ProcessEnv = {},
  audit = false
) => {
  const result = spawnSync(command, args, {
    cwd: consumer,
    env: { ...process.env, ...extra },
    timeout: 60000,
    encoding: "utf8",
    maxBuffer: 4 * 1024 * 1024
  })

  writeFileSync(join(consumer, `${name}.log`), (result.stdout ?? "") + (result.stderr ?? ""))

  assert.ifError(result.error)
  assert(result.status !== null, `${name} terminated by ${result.signal}`)

  if (!audit) {
    assert.equal(result.status, 0, `${name} failed; see its retained log`)
  }

  return result.status
}

copyFileSync(join(root, "tests/qualification/Resource.ts"), join(consumer, "Resource.ts"))
Snapshot.checkDevelopmentPin(manifest)

const pins = {
  "@effect/sql-pg": Snapshot.effectVersion,
  pg: manifest.devDependencies.pg,
  "@types/pg": manifest.devDependencies["@types/pg"],
  "@types/node": manifest.devDependencies["@types/node"],
  typescript: manifest.devDependencies.typescript
}

writeFileSync(
  join(consumer, "package.json"),
  JSON.stringify(
    {
      private: true,
      type: "module",
      dependencies: {
        "effect-jobs": `file:${archive}`,
        effect: Snapshot.effectVersion,
        "drizzle-orm": Snapshot.drizzleSource,
        ...pins
      }
    },
    null,
    2
  ) + "\n"
)

// npm uses its normal strict peer resolver. No force or legacy-peer-deps.
run("npm-install", "npm", ["install", "--strict-peer-deps", "--ignore-scripts", "--no-audit", "--no-fund"])
run("npm-ci", "npm", ["ci", "--strict-peer-deps", "--ignore-scripts", "--no-audit", "--no-fund"])
run("npm-tree", "npm", ["ls", "--all"])

assert.equal(sha256(archive), archiveSha256)
const resolvedGraph = Snapshot.checkInstalledGraph(consumer, { "effect-jobs": manifest.version, ...pins })

for (const file of ["NativeApplication.mts", "NativeQualification.mts", "NativeAmbient.mts"]) {
  writeFileSync(
    join(consumer, file),
    readFileSync(fileURLToPath(new URL(file, import.meta.url)), "utf8").replace(
      '"../Resource.js"',
      '"./Resource.js"'
    )
  )
}

// Negative contract code is a fixture template (like docs fixtures); it is compiled
// with real strict TypeScript here, including its intentionally missing Context.
writeFileSync(
  join(consumer, "ContractProbes.mts"),
  readFileSync(fileURLToPath(new URL("ContractProbes.mts.txt", import.meta.url)), "utf8")
)

writeFileSync(
  join(consumer, "PublicExports.mts"),
  Object.keys(manifest.exports)
    .map((path) => `import ${JSON.stringify(path === "." ? "effect-jobs" : `effect-jobs/${path.slice(2)}`)}`)
    .join("\n") + "\n"
)

writeFileSync(
  join(consumer, "tsconfig.json"),
  JSON.stringify(
    {
      compilerOptions: {
        target: "ES2022",
        module: "NodeNext",
        moduleResolution: "NodeNext",
        strict: true,
        exactOptionalPropertyTypes: true,
        noUncheckedIndexedAccess: true,
        skipLibCheck: true,
        types: ["node"],
        outDir: "compiled"
      },
      include: ["*.mts"]
    },
    null,
    2
  ) + "\n"
)

run("consumer-types", "node", ["node_modules/typescript/bin/tsc", "-p", "tsconfig.json"])
writeFileSync(join(consumer, "BundledDriverDeclarations.mts"), 'import "drizzle-orm/postgres/effect"\n')

// Audit the actual current declarations. Historical snapshot exceptions do not
// transfer to a different release; retain A+B/runtime results independently.
const upstreamExit = run(
  "foreign-declarations-current",
  "node",
  ["node_modules/typescript/bin/tsc", "-p", "tsconfig.json", "--skipLibCheck", "false", "--noEmit"],
  {},
  true
)

const upstreamAudit = {
  status: upstreamExit === 0 ? "PASS" : "FAIL",
  exitCode: upstreamExit,
  blocking: upstreamExit !== 0,
  policy: "A nonzero full declaration audit blocks release independently of runtime checks.",
  scope: "Current packed native consumer with skipLibCheck:false",
  drizzle: Snapshot.drizzleVersion,
  logSha256: sha256(join(consumer, "foreign-declarations-current.log"))
}

// Unsuppress ONLY the deliberate negative source probes and verify each actual diagnostic.
const probes = readFileSync(join(consumer, "ContractProbes.mts"), "utf8")

const negative = probes
  .split("\n")
  .filter((line) => !line.includes("@ts-expect-error"))
  .join("\n")

writeFileSync(join(consumer, "Negative.mts"), negative)

writeFileSync(
  join(consumer, "tsconfig.negative.json"),
  JSON.stringify({
    extends: "./tsconfig.json",
    include: ["Negative.mts"],
    compilerOptions: { noEmit: true }
  })
)

assert.equal(
  run(
    "negative-contracts",
    "node",
    ["node_modules/typescript/bin/tsc", "-p", "tsconfig.negative.json", "--pretty", "false"],
    {},
    true
  ),
  1
)

const diagnostics = readFileSync(join(consumer, "negative-contracts.log"), "utf8")
  .split("\n")
  .filter((line) => line.includes("error TS"))
  .map((line) => {
    const match = /^Negative\.mts\((\d+),\d+\): error (TS\d+):/.exec(line)
    assert(match?.[1] && match[2], `Unexpected diagnostic: ${line}`)

    return { line: Number(match[1]), code: match[2] }
  })

const oracleNames = [
  "decodedAttempts",
  "badQueryError",
  "badTransactionError",
  "badJoinedError",
  "badOutput",
  "missingCaller",
  "values({ id:",
  "badQueueObject",
  "missingQueueChoice"
]

assert.equal(diagnostics.length, oracleNames.length)

for (const [i, diagnostic] of diagnostics.entries()) {
  const expected = oracleNames[i]
  assert(expected && negative.split("\n")[diagnostic.line - 1]?.includes(expected))
}

const Native = Schema.Struct({
  runtime: Schema.String,
  runtimeVersion: Schema.String,
  success: Schema.Literal(true),
  drizzle: Schema.Literal(Snapshot.drizzleVersion),
  effect: Schema.Literal(Snapshot.effectVersion),
  nativeDriver: Schema.Literal(`@effect/sql-pg@${Snapshot.effectVersion}`),
  passed: Schema.NonEmptyArray(Schema.NonEmptyString),
  cleanup: Schema.Struct({ schemas: Schema.Literal(0), roles: Schema.Literal(0) })
})

const Ambient = Schema.Struct({
  runtime: Schema.String,
  success: Schema.Literal(true),
  checks: Schema.NonEmptyArray(Schema.NonEmptyString)
})

const read = (path: string): unknown => JSON.parse(readFileSync(path, "utf8"))
const receipts = []

for (const runtime of ["node", "bun"]) {
  run(`${runtime}-exports`, runtime, ["compiled/PublicExports.mjs"])
  const evidence = join(consumer, `${runtime}-evidence.json`)

  run(`${runtime}-native`, runtime, ["compiled/NativeQualification.mjs"], {
    NATIVE_EVIDENCE_FILE: evidence
  })

  const receipt = read(evidence)
  assert(Schema.is(Native)(receipt))
  assert.equal(receipt.runtime, runtime)
  assert.equal(receipt.runtimeVersion, runtime === "node" ? "v24.15.0" : "1.4.2")
  assert.deepEqual(receipt.cleanup, { schemas: 0, roles: 0 })
  const ambientEvidence = join(consumer, `${runtime}-ambient-evidence.json`)

  run(`${runtime}-ambient`, runtime, ["compiled/NativeAmbient.mjs"], {
    AMBIENT_EVIDENCE_FILE: ambientEvidence
  })

  const ambient = read(ambientEvidence)
  assert(Schema.is(Ambient)(ambient))
  assert.equal(ambient.runtime, runtime)
  receipts.push({ ...receipt, ambient })
}

const receipt = {
  normalChecks: { status: "PASS", skipLibCheck: true },
  archiveSha256,
  npmLockSha256: sha256(join(consumer, "package-lock.json")),
  rootManifestSha256: sha256(join(root, "package.json")),
  upstreamAudit,
  resolvedGraph,
  negativeDiagnostics: diagnostics,
  declarationSetting: "skipLibCheck:true; upstream full declaration check separately recorded",
  publicExportCount: Object.keys(manifest.exports).length,
  receipts
}

writeFileSync(join(consumer, "receipt.json"), JSON.stringify(receipt, null, 2) + "\n")
console.log(`Packed native A+B/runtime PASS; artifact sha256=${receipt.archiveSha256}`)
console.log(`Current foreign declarations: ${upstreamAudit.status}; receipts=${fixture.evidence}`)

// Report the independent runtime receipts before propagating the full audit failure.
if (upstreamAudit.blocking) {
  process.exitCode = 1
}
