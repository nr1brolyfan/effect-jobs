import type { Page } from "@playwright/test"
import * as Array from "effect/Array"
import * as Effect from "effect/Effect"
import { runFixture } from "./FixtureServer.ts"

// The fixture serves the pinned axe-core script on its own origin.
declare const axe: typeof import("axe-core")

export const auditAccessibility = (page: Page) =>
  runFixture(
    Effect.gen(function* () {
      yield* Effect.promise(() => page.addScriptTag({ url: "/axe.js" }))

      const result = yield* Effect.promise(() =>
        page.evaluate(() =>
          axe.run(document, {
            runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21aa"] }
          })
        )
      )

      return Array.map(result.violations, (finding) => ({
        id: finding.id,
        targets: Array.map(finding.nodes, (node) => node.target)
      }))
    })
  )
