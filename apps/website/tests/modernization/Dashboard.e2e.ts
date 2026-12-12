import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { resolve } from "node:path"
import { afterAll, beforeAll, test } from "vitest"
import { buildFixture } from "./FixtureServer.js"
import { runQualification } from "./Runner.js"

let fixtures: string
beforeAll(async () => {
  const evidence = resolve(".toolchain")
  await mkdir(evidence, { recursive: true })
  fixtures = await mkdtemp(resolve(evidence, "dashboard-fixtures-"))
  // Browser and Reconciliation serve the same inputs. Compile them once
  // before the independent browsers run, including the shared build receipts.
  const fixture = await buildFixture("apps/playground/tests/fixtures/FixtureEntry.ts")
  const live = await buildFixture("apps/website/tests/ui/BrowserEntry.ts")
  await Promise.all([
    writeFile(resolve(fixtures, "FixtureEntry.js"), fixture.script),
    writeFile(resolve(fixtures, "BrowserEntry.js"), live.script),
    writeFile(resolve(fixtures, "Jobs.css"), Buffer.concat([fixture.css, live.css]))
  ])
})
afterAll(async () => {
  if (fixtures !== undefined) {
    await rm(fixtures, { recursive: true, force: true })
  }
})

for (const name of ["Browser", "Reconciliation", "Primitives"]) {
  test.concurrent(`${name}: retain the complete browser oracle through canonical Vite/StyleX`, async () => {
    const result = await runQualification(
      `vitest-${name}`,
      `apps/website/tests/ui/${name}.ts`,
      { ...process.env, DASHBOARD_FIXTURES_DIRECTORY: fixtures }
    )
    assert.equal(result.exitCode, 0, result.stderr)
  })
}
