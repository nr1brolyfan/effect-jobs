import { setImmediate } from "node:timers/promises"
import { it } from "@effect/vitest"
import * as Boolean from "effect/Boolean"
import * as Effect from "effect/Effect"
import { assert, expect } from "vitest"
import { serve } from "./FixtureServer.js"

const requestFixture = (url: string, init?: RequestInit) =>
  // oxlint-disable-next-line effecttsgo/global-fetch -- The assertion checks the native fetch rejection type.
  fetch(url, init)

it.live("the fixture owns async listener rejection and reports it after closing", () =>
  Effect.gen(function* () {
    const failure = new Error("asset body read failed")

    const origin = yield* Effect.acquireUseRelease(
      Effect.promise(() =>
        serve((request, response) =>
          Boolean.match(request.url === "/broken", {
            onTrue: () =>
              setImmediate().then(() => {
                // oxlint-disable-next-line effect-jobs/no-throw -- The listener must reject with the original error.
                throw failure
              }),
            onFalse: () => {
              response.end("fixture body")
            }
          })
        )
      ),
      (server) =>
        Effect.gen(function* () {
          yield* Effect.promise(() =>
            expect(
              requestFixture(`${server.origin}/broken`, { signal: AbortSignal.timeout(1_000) })
            ).rejects.toBeInstanceOf(TypeError)
          )

          const healthy = yield* Effect.promise(() => requestFixture(server.origin))
          assert.strictEqual(yield* Effect.promise(() => healthy.text()), "fixture body")

          return server.origin
        }),
      (server) =>
        Effect.promise(() =>
          expect(server.close()).rejects.toSatisfy(
            (error: unknown) =>
              error instanceof Error &&
              error.message === "Fixture request failed: GET /broken" &&
              error.cause === failure
          )
        )
    )

    yield* Effect.promise(() => expect(requestFixture(origin)).rejects.toBeInstanceOf(TypeError))
  })
)
