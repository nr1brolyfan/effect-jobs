import { execFileSync } from "node:child_process"
import { copyFileSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import * as Config from "effect/Config"
import * as Console from "effect/Console"
import * as Effect from "effect/Effect"
import { assert } from "vitest"
import manifest from "../package.json" with { type: "json" }
import * as Snapshot from "../tests/qualification/DrizzleSnapshot.ts"
import strict from "../tsconfig.strict.json" with { type: "json" }
import { scopedConsumer } from "./InstalledConsumer.ts"
import { decodeJson, encodeJson, readCandidate, root } from "./Release.ts"

const program = Effect.gen(function* () {
  const artifact = yield* readCandidate()
  const fixture = yield* scopedConsumer("sqlite")
  const cwd = fixture.directory
  const env = { PATH: yield* Config.String("PATH"), HOME: cwd, TMPDIR: cwd, CI: "true" }

  const run = (command: string, args: string[]) =>
    execFileSync(command, args, { cwd, env, timeout: 120_000, stdio: "inherit" })

  const json = (file: string, value: unknown) =>
    Effect.map(encodeJson(value), (text) => writeFileSync(join(cwd, file), text + "\n"))

  const dependencies = {
    "effect-jobs": `file:${artifact.archive}`,
    effect: Snapshot.effectVersion,
    "@effect/sql-sqlite-bun": manifest.devDependencies["@effect/sql-sqlite-bun"],
    "drizzle-orm": Snapshot.drizzleSource,
    "@types/node": manifest.devDependencies["@types/node"],
    typescript: manifest.devDependencies.typescript
  }

  yield* json("package.json", { private: true, type: "module", dependencies })

  yield* json("tsconfig.json", {
    compilerOptions: {
      ...strict.compilerOptions,
      module: "NodeNext",
      target: "ES2022",
      types: ["node"],
      skipLibCheck: false,
      noEmit: true
    },
    include: ["Sqlite.ts"]
  })

  copyFileSync(join(root, "tests/qualification/release/Sqlite.ts"), join(cwd, "Sqlite.ts"))
  run("bun", ["install", "--ignore-scripts"])
  const lock = readFileSync(join(cwd, "bun.lock"), "utf8")
  assert.include(lock, Snapshot.drizzleIntegrity)
  rmSync(join(cwd, "node_modules"), { recursive: true })
  run("bun", ["install", "--ignore-scripts", "--frozen-lockfile"])
  assert.strictEqual(readFileSync(join(cwd, "bun.lock"), "utf8"), lock)

  assert.deepEqual(
    yield* decodeJson(readFileSync(join(cwd, "node_modules/effect-jobs/package.json"), "utf8")),
    manifest
  )

  run(join(cwd, "node_modules/.bin/tsc"), ["-p", "tsconfig.json"])
  run("bun", ["--no-env-file", "--no-install", "Sqlite.ts"])
  assert.deepEqual(yield* readCandidate(), artifact)
  yield* json("receipt.json", { suite: "sqlite", artifact, dependencies })
  yield* Console.log(`Installed Bun SQLite PASS: ${fixture.evidence}`)
})

// oxlint-disable-next-line effect-jobs/no-run-effect -- Standalone installed-consumer entry point.
Effect.runSync(Effect.scoped(program))
