import { execFileSync } from "node:child_process"
import { copyFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import * as Array from "effect/Array"
import * as Boolean from "effect/Boolean"
import * as Config from "effect/Config"
import * as Console from "effect/Console"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as String from "effect/String"
import { assert } from "vitest"
import manifest from "../package.json" with { type: "json" }
import "../tests/postgresql/Source.ts"
import * as Snapshot from "../tests/qualification/DrizzleSnapshot.ts"
import strict from "../tsconfig.strict.json" with { type: "json" }
import { scopedConsumer } from "./InstalledConsumer.ts"
import { readCandidate, encodeJson, root } from "./Release.ts"

const program = Effect.gen(function* () {
  const artifact = yield* readCandidate()
  const fixture = yield* scopedConsumer("postgresql")
  const cwd = fixture.directory

  const env = {
    PATH: Option.getOrUndefined(yield* Config.option(Config.String("PATH"))),
    HOME: cwd,
    TMPDIR: cwd,
    CI: "true"
  }

  const json = (file: string, value: unknown) =>
    Effect.map(encodeJson(value), (text) => writeFileSync(join(cwd, file), text + "\n"))

  yield* json("package.json", {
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

  Array.forEach(["install", "ci"], (command) => {
    execFileSync("npm", [command, ...flags], { cwd, env, timeout: 180_000, stdio: "inherit" })
  })

  Snapshot.verifyDriverIsolation(cwd, true)
  const graph = Snapshot.checkInstalledGraph(cwd, { "effect-jobs": manifest.version })
  assert.strictEqual(graph["effect-jobs"]?.integrity, artifact.integrity)
  copyFileSync(join(root, "tests/postgresql/Installed.mts"), join(cwd, "Installed.mts"))

  yield* json("tsconfig.json", {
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

  const Database = yield* Effect.promise(() => import("../tests/runtime/Database.ts"))

  yield* Effect.forEach(["node", "bun"], (runtime) =>
    Effect.acquireUseRelease(
      Effect.sync(() => Database.postgres()),
      (instance) =>
        Effect.sync(() => {
          const args = Boolean.match(runtime === "bun", {
            onTrue: () => ["--no-env-file", "--no-install"],
            onFalse: () => []
          })

          const result = execFileSync(runtime, [...args, "Installed.mts"], {
            cwd,
            env,
            timeout: 60_000,
            input: instance.childUrl(),
            encoding: "utf8"
          })

          assert.strictEqual(String.trim(result), "PASS")
        }),
      (instance) => Effect.sync(() => instance.close())
    )
  )

  assert.deepEqual(yield* readCandidate(), artifact)
  yield* json("receipt.json", { artifact, graph, runtimes: ["node", "bun"] })
  yield* Console.log(`Installed PostgreSQL PASS: ${fixture.evidence}`)
}).pipe(Effect.scoped)

// oxlint-disable-next-line effect-jobs/no-run-effect -- Start the PostgreSQL qualification CLI at the Node entry point.
const completion = Effect.runPromise(program)

// oxlint-disable-next-line effect-jobs/no-await -- Node must wait for cleanup and propagate CLI failures.
await completion
