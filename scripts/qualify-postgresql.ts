import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { copyFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import manifest from "../package.json" with { type: "json" }
import "../tests/postgresql/Source.ts"
import * as Snapshot from "../tests/qualification/DrizzleSnapshot.ts"
import strict from "../tsconfig.strict.json" with { type: "json" }
import { installedConsumer } from "./InstalledConsumer.ts"
import { candidate, root } from "./Release.ts"

const artifact = candidate()
using fixture = installedConsumer("postgresql")
const cwd = fixture.directory
const env = { PATH: process.env["PATH"], HOME: cwd, TMPDIR: cwd, CI: "true" }

const json = (file: string, value: unknown) =>
  writeFileSync(join(cwd, file), JSON.stringify(value, null, 2) + "\n")

json("package.json", {
  private: true,
  type: "module",
  dependencies: {
    "effect-jobs": `file:${artifact.archive}`,
    effect: Snapshot.effectVersion,
    "drizzle-orm": Snapshot.drizzleSource,
    typescript: manifest.devDependencies.typescript,
    "@types/node": manifest.devDependencies["@types/node"]
  }
})

const flags = ["--strict-peer-deps", "--ignore-scripts", "--no-audit", "--no-fund"]

for (const command of ["install", "ci"]) {
  execFileSync("npm", [command, ...flags], { cwd, env, timeout: 180_000, stdio: "inherit" })
}

Snapshot.verifyDriverIsolation(cwd, true)
const graph = Snapshot.checkInstalledGraph(cwd, { "effect-jobs": manifest.version })
assert.equal(graph["effect-jobs"]?.integrity, artifact.integrity)
copyFileSync(join(root, "tests/postgresql/Installed.mts"), join(cwd, "Installed.mts"))

json("tsconfig.json", {
  compilerOptions: {
    ...strict.compilerOptions,
    module: "NodeNext",
    target: "ES2022",
    types: ["node"],
    skipLibCheck: false,
    noEmit: true
  },
  include: ["Installed.mts"]
})

execFileSync(join(cwd, "node_modules/.bin/tsc"), ["-p", "tsconfig.json"], {
  cwd,
  env,
  timeout: 60_000,
  stdio: "inherit"
})

const Database = await import("../tests/runtime/Database.ts")

for (const runtime of ["node", "bun"]) {
  const instance = Database.postgres()

  try {
    const args = runtime === "bun" ? ["--no-env-file", "--no-install"] : []

    const result = execFileSync(runtime, [...args, "Installed.mts"], {
      cwd,
      env,
      timeout: 60_000,
      input: instance.childUrl(),
      encoding: "utf8"
    })

    assert.equal(result.trim(), "PASS")
  } finally {
    instance.close()
  }
}

assert.deepEqual(candidate(), artifact)
json("receipt.json", { artifact, graph, runtimes: ["node", "bun"] })
console.log(`Installed PostgreSQL PASS: ${fixture.evidence}`)
