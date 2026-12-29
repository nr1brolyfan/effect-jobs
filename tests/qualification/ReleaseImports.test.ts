import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempDisposableSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "vitest"
import manifest from "../../package.json" with { type: "json" }
import { checkGraph, parseImports } from "../../scripts/release-imports.ts"
import { candidate, checkManifest, filename, hashes } from "../../scripts/Release.ts"

test("only the alpha.7 package surface is public", () => {
  checkManifest()

  const removed = [
    "Job",
    "JobApi",
    "JobWorker",
    "JobProducer",
    "Testing",
    "PostgreSqlJobs",
    "DurableObjectSqlite",
    "dist/index.js"
  ]

  for (const name of removed) {
    assert.equal(Object.hasOwn(manifest.exports, `./${name}`), false)
  }

  // Exercise native package exports without Vitest's module resolver.
  execFileSync(process.execPath, [
    "--input-type=module",
    "-e",
    `import assert from "node:assert/strict"
     for (const name of process.argv.slice(1)) {
       await assert.rejects(import("effect-jobs/" + name), { code: "ERR_PACKAGE_PATH_NOT_EXPORTED" })
     }`,
    ...removed
  ])
})

test("archive graph ignores comments and literal prose, and parses import syntax", () => {
  const result = parseImports([
    {
      filename: "Job.js",
      source: `
/** @example import * as Job from "effect-jobs/Job" */
// import "comment-only"
const prose = 'from "string-only"'
const template = \`import("template-only")\`
const regex = /import[(]"regex-only"[)]/
import /* gap */ { Effect } from /* gap */ "effect"
import "node:fs"
export * from "drizzle-orm/pg-core"
const dynamic = import(/* gap */ "actual-dynamic")
const escaped = import("\\u0065scaped")
const nested = \`text \${import("nested-dynamic")}\`
const templateImport = import(\`template-dynamic\`)
`
    },
    {
      filename: "Job.d.ts",
      source: `
/** @import { Job } from "comment-only" */
import type { Effect } from "effect"
export type Job = import(/* gap */ "actual-type").Job
import Alias = require("actual-require")
export { Job as Other } from "actual-export"
`
    }
  ])

  assert.deepEqual(
    result.map((entry) => entry.imports),
    [
      [
        "effect",
        "node:fs",
        "drizzle-orm/pg-core",
        "actual-dynamic",
        "escaped",
        "nested-dynamic",
        "template-dynamic"
      ],
      ["effect", "actual-type", "actual-require", "actual-export"]
    ]
  )
})

test("transitive JS and declaration dependencies must stay portable", () => {
  const entry = { subpath: ".", import: "dist/index.js", types: "dist/index.d.ts" }

  const check = (js: string, types = "export {}") =>
    checkGraph(
      [
        { filename: entry.import, source: 'import "effect"; export * from "./job.js"' },
        { filename: entry.types, source: 'export * from "./job.js"' },
        { filename: "dist/job.js", source: js },
        { filename: "dist/job.d.ts", source: types }
      ],
      [entry]
    )

  assert.deepEqual(check("export {}"), { ".": ["effect"] })

  for (const source of [
    'import "effect-jobs/Job"',
    'export * from "node:fs"',
    'import("other")',
    'require("pg")'
  ]) {
    assert.throws(() => check(source), /Unexpected dependency/)
  }

  assert.throws(() => check('import("./missing.js")'), /Missing relative import/)
  assert.throws(() => check('import("../outside.js")'), /Invalid relative import/)
  assert.throws(() => check("import(name)"), /Computed import/)
  assert.throws(() => check('import "drizzle-orm"'), /Wrong peers/)
  assert.throws(() => check("", 'export type T = import("alchemy").T'), /Wrong peers/)
  assert.throws(() => check("", 'export type T = import("./missing.js").T'), /Missing relative import/)
})

test("an archive substitution fails with the original receipt", () => {
  using scratch = mkdtempDisposableSync(join(tmpdir(), "effect-jobs-digest-"))
  const archive = join(scratch.path, filename)
  writeFileSync(archive, "original")
  const digest = hashes(archive)

  writeFileSync(
    join(scratch.path, "artifact.json"),
    JSON.stringify({
      name: manifest.name,
      version: manifest.version,
      filename,
      ...digest
    })
  )

  assert.equal(candidate(archive, digest.sha256).sha256, digest.sha256)
  assert.throws(() => candidate(archive, "wrong"), /differs from handoff/)
  writeFileSync(archive, "changed")
  assert.throws(() => candidate(archive, digest.sha256), /deep-equal/)
})
