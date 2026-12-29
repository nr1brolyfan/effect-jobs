import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs"
import { join, resolve } from "node:path"

// Keep Alchemy's local state, CLI configuration and workerd files disposable.
const root = resolve(import.meta.dirname, "../..")
const scratch = mkdtempSync(join(root, ".local-test-"))
const cwd = join(scratch, "worker")

try {
  mkdirSync(cwd)
  mkdirSync(join(cwd, "home"))
  mkdirSync(join(cwd, "tmp"))
  symlinkSync(resolve(root, "../../node_modules"), join(cwd, "node_modules"))
  symlinkSync(resolve(root, "../playground"), join(scratch, "playground"))

  for (const file of [
    "package.json",
    "src",
    "edge",
    "hosting/Page.ts",
    "hosting/Target.ts",
    "tests/native/Local.ts"
  ]) {
    cpSync(join(root, file), join(cwd, file), { recursive: true })
  }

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
        PATH: process.env["PATH"],
        HOME: join(cwd, "home"),
        TMPDIR: join(cwd, "tmp"),
        CI: "true",
        ALCHEMY_TEST_DEV: "true",
        ALCHEMY_TELEMETRY_DISABLED: "1"
      },
      stdio: "inherit"
    }
  )

  assert.equal(result.status, 0)
} finally {
  rmSync(scratch, { recursive: true, force: true })
}
