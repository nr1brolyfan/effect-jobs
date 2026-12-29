import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import manifest from "../package.json" with { type: "json" }
import { checkGraph } from "./release-imports.ts"
import { candidate, checkManifest, modules, root } from "./Release.ts"

checkManifest()
const artifact = candidate()

const tar = (...args: string[]) => execFileSync("tar", args, { timeout: 60_000, maxBuffer: 8 * 1024 * 1024 })

const entries = tar("-tzf", artifact.archive).toString().trimEnd().split("\n")
assert.equal(new Set(entries).size, entries.length, "Duplicate archive paths")

assert(
  tar("-tvzf", artifact.archive)
    .toString()
    .trimEnd()
    .split("\n")
    .every((line) => line.startsWith("-")),
  "Only regular files may be packed"
)

const required = new Set(["package.json", ...manifest.files.filter((file) => file !== "dist")])
const sources = []

for (const entry of entries) {
  assert.match(
    entry,
    /^package\/(?:dist\/(?:[\w-]+\/)*[\w-]+\.(?:js|d\.ts)(?:\.map)?|(?:docs|specs)\/[\w-]+\.md|package\.json|README\.md|CHANGELOG\.md|LICENSE)$/
  )

  const filename = entry.slice("package/".length)
  const packed = tar("-xOf", artifact.archive, entry)

  if (!filename.startsWith("dist/")) {
    assert(required.delete(filename), `Unexpected ${filename}`)
  }

  if (filename === "package.json") {
    assert.deepEqual(JSON.parse(packed.toString()), manifest)
    continue
  }

  assert.deepEqual(packed, readFileSync(join(root, filename)), `Packed byte mismatch: ${filename}`)

  if (filename.endsWith(".map")) {
    assert(entries.includes(entry.slice(0, -4)), `Orphan map ${filename}`)
  } else if (filename.startsWith("dist/")) {
    const source = packed.toString()

    assert.doesNotMatch(
      source,
      /effect-auth|process\.env|Bun\.env/,
      `Private dependency or environment access in ${filename}`
    )

    sources.push({ filename, source })
  }
}

assert.deepEqual([...required], [], "Missing package files")
const graph = checkGraph(sources, modules)
assert.deepEqual(candidate(), artifact)
console.log(JSON.stringify({ ...artifact, fileCount: entries.length, graph }, null, 2))
