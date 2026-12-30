import { spawnSync } from "node:child_process"
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs"
import { join, resolve } from "node:path"
import { NodeRuntime } from "@effect/platform-node"
import * as Config from "effect/Config"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import { assert } from "vitest"

// Keep Alchemy's local state, CLI configuration and workerd files disposable.
const root = resolve(import.meta.dirname, "../..")

const run = Effect.gen(function* () {
  const scratch = yield* Effect.acquireRelease(
    Effect.sync(() => mkdtempSync(join(root, ".local-test-"))),
    (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true }))
  )

  const cwd = join(scratch, "worker")

  mkdirSync(cwd)
  mkdirSync(join(cwd, "home"))
  mkdirSync(join(cwd, "tmp"))
  symlinkSync(resolve(root, "../../node_modules"), join(cwd, "node_modules"))
  symlinkSync(resolve(root, "../playground"), join(scratch, "playground"))

  yield* Effect.forEach(
    ["package.json", "src", "edge", "hosting/Page.ts", "hosting/Target.ts", "tests/native/Local.ts"],
    (file) => Effect.sync(() => cpSync(join(root, file), join(cwd, file), { recursive: true }))
  )

  const result = spawnSync(
    "timeout",
    [
      "--kill-after=5s",
      "75s",
      "bun",
      "--no-env-file",
      "node_modules/@alchemy.run/test/bin/alchemy-test.ts",
      "--concurrency",
      "1",
      "--retry",
      "0",
      "tests/native/Local.ts"
    ],
    {
      cwd,
      env: {
        PATH: Option.getOrUndefined(yield* Config.option(Config.String("PATH"))),
        HOME: join(cwd, "home"),
        TMPDIR: join(cwd, "tmp"),
        CI: "true",
        ALCHEMY_TEST_DEV: "true",
        ALCHEMY_TELEMETRY_DISABLED: "1"
      },
      stdio: "inherit"
    }
  )

  assert.strictEqual(result.status, 0)
})

NodeRuntime.runMain(Effect.scoped(run))
