import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

assert.equal(process.argv.length, 3, "Pass the immutable local npm archive")
const archive = resolve(process.argv[2])
const consumer = await mkdtemp(join(tmpdir(), "jobs-sqlite-flow-consumer-"))
const run = (binary, args, extraEnv) =>
  execFileSync(binary, args, {
    cwd: consumer,
    env: { ...process.env, ...extraEnv },
    stdio: "inherit",
    timeout: 90_000
  })
try {
  await writeFile(
    join(consumer, "package.json"),
    JSON.stringify({
      private: true,
      type: "module",
      dependencies: { "effect-jobs": `file:${archive}`, effect: "4.1.3" },
      devDependencies: { "@cloudflare/workers-types": "5.20261108.1" }
    })
  )
  await copyFile(
    join(import.meta.dirname, "packed/Worker.mts"),
    join(consumer, "Worker.mts")
  )
  run("npm", [
    "install",
    "--ignore-scripts",
    "--omit=optional",
    "--strict-peer-deps",
    "--no-audit",
    "--no-fund",
    "--prefer-offline"
  ])
  run(resolve(import.meta.dirname, "../do-sqlite-atomicity/node_modules/.bin/tsc"), [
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
  ])
  console.log(
    JSON.stringify({
      archiveSha256: createHash("sha256")
        .update(await readFile(archive))
        .digest("hex")
    })
  )
  run(
    process.execPath,
    [
      "--test",
      "--test-force-exit",
      "--test-timeout=30000",
      "--test-name-pattern=^packed SQLite flow",
      join(import.meta.dirname, "Qualification.mjs")
    ],
    {
      JOBS_DO_SQLITE_FLOW_PACKED_CONSUMER: consumer
    }
  )
} finally {
  await rm(consumer, { recursive: true, force: true })
}
