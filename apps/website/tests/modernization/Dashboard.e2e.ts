import { it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import { expect } from "vitest"
import { runQualification } from "./Runner.ts"

it.live.each(["Browser", "Reconciliation", "Primitives"])(`%s: qualify the dashboard in Chromium`, (name) =>
  Effect.gen(function* () {
    const result = yield* Effect.promise(() =>
      runQualification(`vitest-${name}`, `apps/website/tests/ui/${name}.ts`)
    )

    expect(result.exitCode, result.stderr).toBe(0)
  })
)
