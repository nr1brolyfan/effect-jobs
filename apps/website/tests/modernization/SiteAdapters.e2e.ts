import { it } from "@effect/vitest"
import * as Boolean from "effect/Boolean"
import * as Effect from "effect/Effect"
import * as String from "effect/String"
import { expect } from "vitest"
import { serveGuide } from "./Guide.js"
import { runQualification } from "./Runner.js"

it.live.each([
  "site/ApiDesign",
  "site/Browser",
  "site/Favicon.browser",
  "site/Routes",
  "site/JobVisuals",
  "order-tutorial/Content",
  "order-tutorial/Corrections"
])("%s: canonical built documentation, routes, browser and no-JS controls", (entry) => {
  const qualify = (env: NodeJS.ProcessEnv) =>
    Effect.gen(function* () {
      const result = yield* Effect.promise(() =>
        runQualification(String.replaceAll(entry, "/", "-"), `apps/website/tests/${entry}.ts`, env)
      )

      expect(result.exitCode, result.stderr).toBe(0)
    })

  return Boolean.match(entry === "site/JobVisuals" || entry === "order-tutorial/Corrections", {
    onTrue: () =>
      Effect.acquireUseRelease(
        Effect.promise(serveGuide),
        (server) => qualify({ ...process.env, DOCS_CORRECTIONS_URL: server.origin }),
        (server) => Effect.promise(() => server.close())
      ),
    onFalse: () => qualify(process.env)
  })
})
