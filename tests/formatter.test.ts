import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempDisposableSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import * as Array from "effect/Array"
import * as String from "effect/String"
import { expect, it } from "vitest"

const root = fileURLToPath(new URL("../", import.meta.url))

it("keeps Markdown policy explicit and runtime exclusions disjoint from tracked files", () => {
  {
    using scratch = mkdtempDisposableSync(join(root, "formatter-probe-"))
    const directory = scratch.path

    const invalid = "const   x=1;"
    writeFileSync(join(directory, "guide.md"), "# Heading    \n")

    Array.forEach([".alchemy", ".wrangler", "node_modules", "dist", "coverage", ".toolchain"], (name) => {
      mkdirSync(join(directory, name))
      writeFileSync(join(directory, name, "generated.ts"), invalid)
    })

    const check = () =>
      spawnSync(join(root, "node_modules/.bin/vp"), ["fmt", "--check", directory], {
        cwd: root,
        encoding: "utf8",
        timeout: 10000
      })

    const source = join(directory, "source.ts")
    writeFileSync(source, "export const x = 1\n")
    const clean = check()
    expect(clean.status, clean.stdout + clean.stderr).toBe(0)
    writeFileSync(source, invalid)
    const dirty = check()
    expect(dirty.status).toBe(1)
    expect(dirty.stdout + dirty.stderr).toContain("source.ts")
  }

  // Git is an intentional test-tool FFI boundary, not application logic.
  const result = spawnSync("git", ["ls-files", "-z"], {
    cwd: root,
    encoding: "utf8",
    timeout: 10_000
  })

  expect(result.error).toBeUndefined()
  expect(result.status, result.stderr).toBe(0)
  const runtime = /(^|\/)(\.toolchain|\.alchemy|\.wrangler|node_modules|coverage|dist)\//
  expect(Array.filter(String.split(result.stdout, "\0"), (path) => runtime.test(path))).toEqual([])
}, 25000)
