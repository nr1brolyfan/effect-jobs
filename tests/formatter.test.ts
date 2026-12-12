import { spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { expect, it } from "vitest"

const root = fileURLToPath(new URL("../", import.meta.url))

it("keeps Markdown policy explicit and runtime exclusions disjoint from tracked files", () => {
  const config: { readonly ignorePatterns: ReadonlyArray<string> } = JSON.parse(
    readFileSync(new URL("../.oxfmtrc.json", import.meta.url), "utf8")
  )
  expect(config.ignorePatterns).toEqual([
    "**/*.md",
    "**/.alchemy/**",
    "**/.wrangler/**",
    "**/node_modules/**",
    "**/dist/**",
    "**/coverage/**",
    "**/.toolchain/**",
    "**/bun.lock"
  ])

  // Git is an intentional test-tool FFI boundary, not application logic.
  const result = spawnSync("git", ["ls-files", "-z"], {
    cwd: root,
    encoding: "utf8",
    timeout: 10_000
  })
  expect(result.error).toBeUndefined()
  expect(result.status, result.stderr).toBe(0)
  const runtime = /(^|\/)(\.toolchain|\.alchemy|\.wrangler|node_modules|coverage|dist)\//
  expect(result.stdout.split("\0").filter((path) => runtime.test(path))).toEqual([])
})
