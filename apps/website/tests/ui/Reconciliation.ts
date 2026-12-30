import { NodeRuntime } from "@effect/platform-node"
import { expect } from "@playwright/test"
import * as Effect from "effect/Effect"
import * as MutableRef from "effect/MutableRef"
import { withPreview } from "./Preview.ts"

NodeRuntime.runMain(
  withPreview((page, origin) =>
    Effect.gen(function* () {
      // oxlint-disable-next-line effect-jobs/no-run-effect -- Playwright awaits the route handler's promise before completing interception.
      const runRoute = Effect.runPromiseWith(yield* Effect.context<never>())
      const observed = MutableRef.make<{ writes: number; input: string | null }>({ writes: 0, input: null })

      yield* Effect.promise(() =>
        page.route("**/api/jobs/operator", (route) => {
          MutableRef.update(observed, ({ writes }) => ({
            writes: writes + 1,
            input: route.request().postData()
          }))

          return runRoute(
            Effect.gen(function* () {
              yield* Effect.promise(() => route.fetch())
              yield* Effect.promise(() => route.abort())
            })
          )
        })
      )

      yield* Effect.promise(() => page.goto(`${origin}/jobs`))
      yield* Effect.promise(() => page.getByRole("button", { name: /orders.export/ }).click())
      yield* Effect.promise(() => page.getByRole("button", { name: "Pause" }).click())
      yield* Effect.promise(() => page.getByRole("button", { name: "Confirm" }).click())
      yield* Effect.promise(() => expect(page.getByRole("status")).toContainText("Outcome unknown"))
      yield* Effect.promise(() => page.reload())

      yield* Effect.promise(() =>
        expect(page.getByRole("button", { name: "Launch scenario" })).toBeDisabled()
      )

      const lookup = page.waitForRequest("**/api/jobs/receipt")
      yield* Effect.promise(() => page.getByRole("button", { name: "Check receipt" }).click())

      expect((yield* Effect.promise(() => lookup)).postData()).toEqual(MutableRef.get(observed).input)

      yield* Effect.promise(() => expect(page.getByRole("status")).toContainText("Pause: Applied"))
      yield* Effect.promise(() => expect(page.getByRole("button", { name: "Resume" })).toBeVisible())
      expect(MutableRef.get(observed).writes).toBe(1)
    })
  )
)
