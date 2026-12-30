import { NodeRuntime } from "@effect/platform-node"
import { expect } from "@playwright/test"
import * as Effect from "effect/Effect"
import { withPreview } from "./Preview.ts"

NodeRuntime.runMain(
  withPreview((page, origin) =>
    Effect.gen(function* () {
      expect((yield* Effect.promise(() => page.request.get(`${origin}/docs/playground`))).status()).toBe(200)
      expect((yield* Effect.promise(() => page.request.get(`${origin}/api/jobs`))).status()).toBe(401)
      expect((yield* Effect.promise(() => page.request.get(`${origin}/jobs/private`))).status()).toBe(404)

      expect((yield* Effect.promise(() => page.request.post(`${origin}/api/demo/operator`))).status()).toBe(
        404
      )

      yield* Effect.promise(() => page.goto(`${origin}/demo`))
      yield* Effect.promise(() => expect(page.getByText("Public demo · Read only")).toBeVisible())

      yield* Effect.promise(() =>
        expect(page.getByRole("button", { name: /orders.email/ }).first()).toBeVisible()
      )

      yield* Effect.promise(() =>
        expect(page.getByRole("button", { name: "Launch scenario" })).toHaveCount(0)
      )

      yield* Effect.promise(() => page.goto(`${origin}/jobs`))
      const launch = page.getByRole("button", { name: "Launch scenario" })
      yield* Effect.promise(() => launch.click())
      const detail = page.getByRole("region", { name: "Run details" })
      yield* Effect.promise(() => expect(detail).toContainText("Progress: 4 / 4", { timeout: 10000 }))
      yield* Effect.promise(() => expect(detail).toContainText("Succeeded"))
      yield* Effect.promise(() => page.getByLabel("Search").fill("payments"))
      yield* Effect.promise(() => expect(page.locator("tbody tr")).toHaveCount(1))
      yield* Effect.promise(() => page.getByRole("button", { name: /orders.charge/ }).click())
      yield* Effect.promise(() => expect(detail).toContainText("Failure: Domain"))
      yield* Effect.promise(() => page.getByRole("button", { name: "Retry", exact: true }).click())

      yield* Effect.promise(() =>
        expect(page.getByRole("dialog")).toContainText("may duplicate side effects")
      )

      yield* Effect.promise(() => page.keyboard.press("Escape"))

      yield* Effect.promise(() =>
        expect(page.getByRole("button", { name: "Retry", exact: true })).toBeFocused()
      )

      yield* Effect.promise(() => page.getByRole("button", { name: "Retry", exact: true }).click())
      yield* Effect.promise(() => page.getByRole("button", { name: "Confirm" }).click())
      yield* Effect.promise(() => expect(detail).toContainText("Succeeded"))
      yield* Effect.promise(() => detail.getByRole("button", { name: "Previous run" }).click())
      yield* Effect.promise(() => expect(detail).toContainText("Retry · Applied"))
      yield* Effect.promise(() => page.setViewportSize({ width: 375, height: 812 }))

      expect(
        yield* Effect.promise(() => page.evaluate(() => document.documentElement.scrollWidth))
      ).toBeLessThanOrEqual(375)
    })
  )
)
