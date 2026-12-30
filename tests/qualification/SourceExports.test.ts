import * as Array from "effect/Array"
import * as Record from "effect/Record"
import { describe, expect, it } from "vitest"
import repository from "../../package.json" with { type: "json" }
import { publicModules } from "../../scripts/SourceExports.ts"

const manifest = (target: unknown, subpath = "./testing") => ({
  exports: { [subpath]: target }
})

const target = {
  types: "./dist/TestJobs.d.ts",
  import: "./dist/TestJobs.js"
}

describe("public export source mapping", () => {
  it("maps the testing namespace to TestJobs and keeps the public name", () => {
    expect(publicModules(manifest(target))).toEqual([
      {
        subpath: "./testing",
        name: "testing",
        source: "src/TestJobs.ts",
        import: "dist/TestJobs.js",
        types: "dist/TestJobs.d.ts"
      }
    ])

    expect(
      Record.fromEntries(Array.map(publicModules(repository), (entry) => [entry.name, entry.source] as const))
    ).toEqual({
      index: "src/index.ts",
      testing: "src/TestJobs.ts",
      workflow: "src/WorkflowJob.ts",
      cli: "src/Cli.ts",
      postgres: "src/Postgres.ts",
      sqlite: "src/Sqlite.ts",
      alchemy: "src/Alchemy.ts"
    })
  })

  it.each([
    "../outside.js",
    "/dist/Jobs.js",
    "./dist/../Jobs.js",
    "./dist/./Jobs.js",
    "./dist//Jobs.js",
    "./dist/%2e%2e/Jobs.js",
    "./dist/Jobs.js?query",
    "./dist/Jobs.js#fragment",
    "./dist\\Jobs.js",
    "./src/Jobs.js"
  ])("rejects noncanonical or escaping import target %s", (value) => {
    expect(() => publicModules(manifest({ ...target, import: value }))).toThrow()
  })

  it("rejects private/wildcard subpaths and divergent declaration targets", () => {
    Array.forEach(["./postgresql/PostgreSqlJobs", "./*", "./../Job"], (subpath) => {
      expect(() => publicModules(manifest(target, subpath))).toThrow()
    })

    expect(() => publicModules(manifest({ ...target, types: "./dist/Job.d.ts" }))).toThrow()
    expect(() => publicModules(manifest({ ...target, default: target.import }))).toThrow()
    expect(() => publicModules({ exports: null })).toThrow()
    expect(() => publicModules({ exports: [] })).toThrow()
  })
})
