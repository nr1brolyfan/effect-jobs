import { execFileSync, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
// Bounded scoped payload qualification. Broader playground gates are reported too.

const root = resolve(import.meta.dirname, "../../../../..")
const output = resolve(root, ".toolchain/payload-evidence")
mkdirSync(output, { recursive: true })
const receiptPath = resolve(output, "qualification.json")
rmSync(receiptPath, { force: true })

const git = (...args: string[]) =>
  execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 8 * 1024 * 1024 })

const payloadFiles = git(
  "ls-files",
  "-z",
  "--",
  "apps/playground/src/features/jobs/payload",
  "apps/website/tests/ui/payload"
)
  .split("\0")
  .filter(Boolean)

const cryptoFiles = [
  "packages/playground-contracts/src/SyntheticCryptoFixture.ts",
  "packages/playground-contracts/tests/SyntheticCryptoFixture.test.ts"
]

const scopedFiles = [...payloadFiles, ...cryptoFiles]

const hash = (path: string) =>
  createHash("sha256")
    .update(readFileSync(resolve(root, path)))
    .digest("hex")

const inputs = Object.fromEntries(
  [
    ...scopedFiles,
    "bun.lock",
    "package.json",
    "apps/playground/package.json",
    "apps/playground/vite.config.ts",
    "apps/playground/tests/fixtures/BuildFixture.ts",
    "apps/website/tests/modernization/FixtureServer.ts",
    "packages/playground-contracts/package.json",
    "packages/playground-contracts/src/Jobs.ts",
    "tsconfig.playground.json",
    "tools/lint/oxlint.json",
    "vite.config.ts"
  ].map((path) => [path, hash(path)])
)

const diffHash = () =>
  createHash("sha256")
    .update(git("diff", "--binary", "HEAD"))
    .digest("hex")

const head = git("rev-parse", "HEAD").trim()
const headTree = git("rev-parse", "HEAD^{tree}").trim()
const trackedDiffSha256 = diffHash()

const run = (name: string, command: readonly [string, ...string[]], scope: string) => {
  const start = Date.now()

  const child = spawnSync(command[0], command.slice(1), {
    cwd: root,
    encoding: "utf8",
    timeout: 600_000,
    maxBuffer: 16 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"]
  })

  const log = `${child.error?.message ?? ""}\n${child.stdout ?? ""}\n${child.stderr ?? ""}`
  writeFileSync(resolve(output, `${name}.log`), log)

  const result = {
    name,
    command,
    scope,
    exit: child.error ? -1 : (child.status ?? -1),
    signal: child.signal,
    error: child.error?.message ?? null,
    millis: Date.now() - start,
    log: `${name}.log`
  }

  console.log(JSON.stringify(result))

  return result
}

const commands: Array<readonly [string, readonly [string, ...string[]], string]> = [
  [
    "fixture-tests",
    [
      "node_modules/.bin/vp",
      "test",
      "run",
      "packages/playground-contracts/tests/SyntheticCryptoFixture.test.ts"
    ],
    "isolated real crypto"
  ],
  [
    "playground-tests",
    ["bun", "run", "playground:test"],
    "contracts and registered playground integration/unit suites"
  ],
  [
    "isolated-types",
    ["node_modules/.bin/tsc", "-p", "apps/website/tests/ui/payload/tsconfig.json"],
    "isolated payload source and fixture types using the registered JobDetail contract"
  ],
  [
    "fixture-build",
    ["bun", "run", "--filter", "@effect-jobs/playground-contracts", "build"],
    "real contracts package"
  ],
  [
    "playground-build",
    ["bun", "run", "playground:build"],
    "contracts, production playground client, canonical site and native Worker build"
  ],
  [
    "playground-check",
    ["bun", "run", "playground:check"],
    "aggregate playground types; supplemental to the scoped payload check"
  ],
  [
    "fixture-lint",
    [
      "node_modules/.bin/effect-tsgo",
      "vp",
      "lint",
      "--deny-warnings",
      "packages/playground-contracts/src/SyntheticCryptoFixture.ts",
      "packages/playground-contracts/tests/SyntheticCryptoFixture.test.ts"
    ],
    "full configured lint for fixture"
  ],
  [
    "scoped-lint",
    [
      "node_modules/.bin/effect-tsgo",
      "vp",
      "lint",
      "--deny-warnings",
      "--tsconfig",
      "apps/website/tests/ui/payload/tsconfig.json",
      ...scopedFiles.filter((path) => path.endsWith(".ts") || path.endsWith(".tsx"))
    ],
    "configured lint for payload sources and fixtures"
  ],
  [
    "playground-lint",
    ["bun", "run", "playground:lint"],
    "aggregate playground lint; supplemental to scoped lint"
  ],
  [
    "scoped-format",
    ["node_modules/.bin/vp", "fmt", "--check", ...scopedFiles],
    "payload sources and fixtures"
  ],
  ["diff-check", ["git", "diff", "--check"], "working diff"],
  [
    "browser",
    ["node", "apps/website/tests/ui/payload/Browser.ts"],
    "isolated compiled real component; no PG/workerd/recorded fixture seed"
  ]
]

const results = commands.map((value) => run(value[0], value[1], value[2]))

for (const [path, before] of Object.entries(inputs)) {
  if (hash(path) !== before) {
    throw new Error(`Input changed during qualification: ${path}`)
  }
}

if (git("rev-parse", "HEAD").trim() !== head || diffHash() !== trackedDiffSha256) {
  throw new Error("Tracked checkout changed during qualification")
}

const required = [
  "fixture-tests",
  "playground-tests",
  "isolated-types",
  "fixture-build",
  "playground-build",
  "fixture-lint",
  "scoped-lint",
  "scoped-format",
  "diff-check",
  "browser"
]

const requiredFailed = results.some((result) => required.includes(result.name) && result.exit !== 0)

const artifacts = Object.fromEntries(
  [
    ...(results.find((result) => result.name === "playground-build")?.exit === 0
      ? ["apps/playground/dist/Client.js", "apps/playground/dist/Jobs.css"]
      : []),
    ...(results.find((result) => result.name === "browser")?.exit === 0
      ? [".toolchain/payload-evidence/browser/receipt.json"]
      : [])
  ].map((path) => [path, hash(path)])
)

const receipt = {
  result: requiredFailed ? "FAIL" : results.every((result) => result.exit === 0) ? "PASS" : "PARTIAL",
  required,
  inputs,
  artifacts,
  results,
  node: process.version,
  bun: execFileSync("bun", ["--version"], { encoding: "utf8" }).trim(),
  head,
  headTree,
  trackedDiffSha256,
  limits:
    "Local build and isolated Chromium component. No real expiry, stored PostgreSQL payload, hosted checks or full CI qualification."
}

writeFileSync(receiptPath, JSON.stringify(receipt, null, 2) + "\n")

if (requiredFailed) {
  process.exitCode = 1
}
