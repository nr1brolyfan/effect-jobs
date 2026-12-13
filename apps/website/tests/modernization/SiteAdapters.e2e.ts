import assert from "node:assert/strict"
import { test } from "vitest"
import { serveGuide } from "./Guide.js"
import { runQualification } from "./Runner.js"

for (const entry of [
  "site/ApiDesign",
  "site/Browser",
  "site/Favicon.browser",
  "site/Routes",
  "site/JobVisuals",
  "order-tutorial/Content",
  "order-tutorial/Corrections"
]) {
  test(`${entry}: canonical built documentation, routes, browser and no-JS controls`, async () => {
    const needsOrigin = entry === "site/JobVisuals" || entry === "order-tutorial/Corrections"
    const server = needsOrigin ? await serveGuide() : undefined

    try {
      const result = await runQualification(
        entry.replaceAll("/", "-"),
        `apps/website/tests/${entry}.ts`,
        server ? { ...process.env, DOCS_CORRECTIONS_URL: server.origin } : process.env
      )

      assert.equal(result.exitCode, 0, result.stderr)
    } finally {
      await server?.close()
    }
  })
}
