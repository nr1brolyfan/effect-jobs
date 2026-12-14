import { expect, test } from "vitest"
import { scope } from "../../scripts/CiScope.js"

const complete = {
  suites: ["core", "playground", "native", "website", "landing"],
  postgresql: true,
  sqlite: true
}

test("unknown, shared, empty and toolchain changes cannot narrow the PR checks", () => {
  expect(scope([])).toEqual(complete)

  for (const path of [
    "src/Job.ts",
    "bun.lock",
    ".github/workflows/ci.yml",
    "packages/playground-contracts/src/Jobs.ts",
    "new/file"
  ]) {
    expect(scope(["README.md", path])).toEqual(complete)
  }

  expect(scope(["README.md"], true)).toEqual({ ...complete, suites: [...complete.suites, "lifecycle"] })
})

test("combine isolated changes, including deleted paths and the guide shared with dashboard tests", () => {
  expect(scope(["README.md"]).suites).toEqual(["core"])
  expect(scope(["apps/website/src/content/docs/concepts/jobs.mdx"]).suites).toEqual(["core", "website"])

  expect(scope(["apps/website/src/content/docs/playground.mdx"]).suites).toEqual([
    "core",
    "website",
    "playground"
  ])

  expect(scope(["apps/playground/src/ui/Button.tsx", "apps/website/src/pages/index.astro"])).toEqual({
    suites: ["core", "playground", "website", "landing"],
    postgresql: false,
    sqlite: false
  })
})

test("keep both runtimes and crash recovery together for PostgreSQL, and union driver changes", () => {
  const pg = "src/postgresql/PostgreSqlJobs.ts"
  const sqlite = "src/internal/do-sqlite/Store.ts"
  expect(scope([pg])).toEqual({ ...complete, sqlite: false })
  expect(scope([sqlite])).toEqual({ ...complete, postgresql: false })
  expect(scope([pg, sqlite])).toEqual(complete)
})
