import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import * as Schema from "effect/Schema"
import manifest from "../../../package.json" with { type: "json" }
import { installedConsumer } from "../../../scripts/InstalledConsumer.ts"
import fixtureManifest from "./package.json" with { type: "json" }

const [profile, path] = process.argv.slice(2)

assert(
  process.argv.length === 4 && (profile === "atomicity" || profile === "flow") && path,
  "Pass atomicity|flow and the immutable local npm archive"
)

const archive = resolve(path)

const archiveSha256 = createHash("sha256")
  .update(await readFile(archive))
  .digest("hex")

const fixture = import.meta.dirname
const flow = resolve(fixture, "../do-sqlite-drain")
using scratch = installedConsumer(`sqlite-${profile}`)
const consumer = scratch.directory
await mkdir(join(consumer, "home"))

const env = {
  PATH: process.env.PATH,
  HOME: join(consumer, "home"),
  TMPDIR: consumer,
  CI: "true"
}

await writeFile(
  join(consumer, "package.json"),
  JSON.stringify({
    private: true,
    type: "module",
    dependencies: { "effect-jobs": `file:${archive}`, effect: fixtureManifest.dependencies.effect },
    ...(profile === "flow"
      ? {
          devDependencies: {
            "@cloudflare/workers-types": fixtureManifest.devDependencies["@cloudflare/workers-types"]
          }
        }
      : {})
  })
)

execFileSync(
  "npm",
  ["install", "--ignore-scripts", "--omit=optional", "--strict-peer-deps", "--no-audit", "--no-fund"],
  {
    cwd: consumer,
    env,
    stdio: "inherit",
    timeout: 60_000
  }
)

const pkg = join(consumer, "node_modules/effect-jobs")

const installed = Schema.decodeSync(
  Schema.fromJsonString(Schema.Struct({ name: Schema.String, version: Schema.String }))
)(await readFile(join(pkg, "package.json"), "utf8"))

assert.equal(installed.name, manifest.name)
assert.equal(installed.version, manifest.version)

assert.equal(
  createHash("sha256")
    .update(await readFile(archive))
    .digest("hex"),
  archiveSha256
)

if (profile === "atomicity") {
  // Only this independent state oracle imports internal installed files.
  execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import assert from "node:assert/strict"
    for (const module of [
      "effect-jobs/dist/internal/do-sqlite/Transaction.js",
      "effect-jobs/dist/internal/do-sqlite/Store.js"
    ]) {
      await assert.rejects(import(module), { code: "ERR_PACKAGE_PATH_NOT_EXPORTED" })
    }
  `
    ],
    { cwd: consumer, env, timeout: 10_000 }
  )

  const source = await readFile(join(fixture, "Worker.mts"), "utf8")
  await copyFile(join(fixture, "Clock.mts"), join(consumer, "Clock.mts"))

  await writeFile(
    join(consumer, "Worker.mts"),
    source.replaceAll('"../../../src/', '"./node_modules/effect-jobs/dist/')
  )
} else {
  await copyFile(join(flow, "packed/Worker.mts"), join(consumer, "Worker.mts"))

  execFileSync(
    join(fixture, "node_modules/.bin/tsc"),
    [
      "--noEmit",
      "--strict",
      "--exactOptionalPropertyTypes",
      "--noUncheckedIndexedAccess",
      "--skipLibCheck",
      "--module",
      "NodeNext",
      "--target",
      "ES2022",
      "--types",
      "@cloudflare/workers-types",
      "Worker.mts"
    ],
    { cwd: consumer, env, stdio: "inherit", timeout: 90_000 }
  )
}

console.log(
  JSON.stringify({ profile, archiveSha256, packedVersion: installed.version, evidence: scratch.evidence })
)

const args =
  profile === "atomicity"
    ? ["--test-timeout=20000", join(fixture, "Atomicity.ts")]
    : ["--test-timeout=30000", "--test-name-pattern=^packed SQLite flow", join(flow, "Qualification.ts")]

const variable =
  profile === "atomicity" ? "JOBS_DO_SQLITE_PACKED_CONSUMER" : "JOBS_DO_SQLITE_FLOW_PACKED_CONSUMER"

execFileSync(process.execPath, ["--test", "--test-force-exit", ...args], {
  cwd: consumer,
  env: { ...env, [variable]: consumer },
  stdio: "inherit",
  timeout: 90_000
})
