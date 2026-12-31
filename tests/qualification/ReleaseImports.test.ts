import { execFileSync } from "node:child_process"
import { mkdtempDisposableSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { it } from "@effect/vitest"
import * as Array from "effect/Array"
import * as Effect from "effect/Effect"
import * as Record from "effect/Record"
import * as Schema from "effect/Schema"
import { expect, test } from "vitest"
import manifest from "../../package.json" with { type: "json" }
import { rewriteDeclarations } from "../../scripts/Declarations.ts"
import { checkGraph, parseImports } from "../../scripts/release-imports.ts"
import { candidate, checkManifest, filename, hashes } from "../../scripts/Release.ts"

test("rewrites only relative declaration imports and preserves literal types", () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "ej-declarations-"))
  const file = join(dir.path, "index.d.ts")

  writeFileSync(
    file,
    `/** źródło */
export * from "./job.ts"
export type Result = import("../store.ts").Row | "./job.ts"
export * from "external.ts"`
  )

  rewriteDeclarations(dir.path)

  expect(readFileSync(file, "utf8")).toBe(`/** źródło */
export * from "./job.js"
export type Result = import("../store.js").Row | "./job.ts"
export * from "external.ts"`)
})

test("only the declared release surface is public", () => {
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

  const exports: Readonly<Record<string, unknown>> = manifest.exports

  Array.forEach(removed, (name) => {
    expect(Record.has(exports, `./${name}`)).toBe(false)
  })

  // Exercise native package exports without Vitest's module resolver.
  execFileSync(process.execPath, [
    "--input-type=module",
    "-e",
    `import { expect } from "vitest"
     import { Array, Effect } from "effect"
     await Effect.runPromise(Effect.forEach(Array.drop(process.argv, 1), name =>
       Effect.promise(() => expect(import("effect-jobs/" + name)).rejects.toMatchObject({ code: "ERR_PACKAGE_PATH_NOT_EXPORTED" }))))`,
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

  expect(Array.map(result, (entry) => entry.imports)).toStrictEqual([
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
  ])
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

  expect(check("export {}")).toStrictEqual({ ".": ["effect"] })

  Array.forEach(
    ['import "effect-jobs/Job"', 'export * from "node:fs"', 'import("other")', 'require("pg")'],
    (source) => {
      expect(() => check(source)).toThrow(/Unexpected dependency/)
    }
  )

  expect(() => check('import("./missing.js")')).toThrow(/Missing relative import/)
  expect(() => check('import("../outside.js")')).toThrow(/Invalid relative import/)
  expect(() => check("import(name)")).toThrow(/Computed import/)
  expect(() => check('import "drizzle-orm"')).toThrow(/Wrong peers/)
  expect(() => check("", 'export type T = import("alchemy").T')).toThrow(/Wrong peers/)
  expect(() => check("", 'export type T = import("./missing.js").T')).toThrow(/Missing relative import/)
})

it.effect("an archive substitution fails with the original receipt", () =>
  Effect.gen(function* () {
    using scratch = mkdtempDisposableSync(join(tmpdir(), "effect-jobs-digest-"))
    const archive = join(scratch.path, filename)
    writeFileSync(archive, "original")
    const digest = hashes(archive)

    writeFileSync(
      join(scratch.path, "artifact.json"),
      yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Json))({
        name: manifest.name,
        version: manifest.version,
        filename,
        ...digest
      })
    )

    expect(candidate(archive, digest.sha256).sha256).toBe(digest.sha256)
    expect(() => candidate(archive, "wrong")).toThrow(/differs from handoff/)
    writeFileSync(archive, "changed")
    expect(() => candidate(archive, digest.sha256)).toThrow(/deep-equal/)
  })
)
