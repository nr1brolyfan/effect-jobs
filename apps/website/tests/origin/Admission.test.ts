import { execFileSync } from "node:child_process"
import { test } from "vitest"

test("preview checks origin before issuing a private session", () => {
  execFileSync("bun", ["--no-env-file", "apps/website/tests/origin/Preview.ts"], { timeout: 20000 })
}, 25000)
