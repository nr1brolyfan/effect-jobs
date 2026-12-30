import { it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import { expect } from "vitest"
import { runQualification } from "./Runner.js"

it.live("DateTime: canonical extraction, DST/ISO, keyboard/touch, focus, CSP and geometry", () =>
  Effect.gen(function* () {
    const result = yield* Effect.promise(() =>
      runQualification("DateTime", "apps/website/tests/ui/DateTime.browser.ts")
    )

    expect(result.exitCode, result.stderr).toBe(0)
  })
)
