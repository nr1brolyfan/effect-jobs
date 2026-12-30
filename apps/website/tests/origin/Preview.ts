import * as Boolean from "effect/Boolean"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import { assert } from "vitest"
import { preview } from "../../../playground-worker/hosting/Preview.ts"

const origin = "http://localhost:8787"

// oxlint-disable-next-line effect-jobs/no-await -- The standalone preview script must finish before Node exits.
await main()

function main() {
  // oxlint-disable-next-line effect-jobs/no-run-effect -- Node entry point for the scoped preview assertions.
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const serve = yield* preview(origin, true)

        yield* Effect.forEach(
          [undefined, "null", "http://127.0.0.1:8787", "https://example.org", origin],
          Effect.fnUntraced(function* (supplied: string | undefined) {
            const response = yield* serve(
              new Request(`${origin}/api/jobs/session`, {
                method: "POST",
                headers: {
                  "Content-Type": "application/json",
                  ...Option.match(Option.fromNullishOr(supplied), {
                    onSome: (Origin) => ({ Origin }),
                    onNone: () => ({})
                  })
                }
              })
            )

            assert.strictEqual(
              response.status,
              Boolean.match(supplied === origin, { onTrue: () => 204, onFalse: () => 403 })
            )

            assert.strictEqual(response.headers.has("set-cookie"), supplied === origin)
          }),
          { discard: true }
        )

        assert.strictEqual((yield* serve(new Request(`${origin}/api/jobs`))).status, 401)
        assert.strictEqual((yield* serve(new Request("http://localhost:8788/demo"))).status, 403)
      })
    )
  )
}
