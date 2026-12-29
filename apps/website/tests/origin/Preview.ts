import assert from "node:assert/strict"
import { Effect } from "effect"
import { preview } from "../../../playground-worker/hosting/Preview.js"

const origin = "http://localhost:8787"

await Effect.runPromise(
  Effect.scoped(
    Effect.gen(function* () {
      const serve = yield* preview(origin, true)

      for (const supplied of [undefined, "null", "http://127.0.0.1:8787", "https://example.org", origin]) {
        const response = yield* serve(
          new Request(`${origin}/api/jobs/session`, {
            method: "POST",
            headers: { "Content-Type": "application/json", ...(supplied ? { Origin: supplied } : {}) }
          })
        )

        assert.equal(response.status, supplied === origin ? 204 : 403)
        assert.equal(response.headers.has("set-cookie"), supplied === origin)
      }

      assert.equal((yield* serve(new Request(`${origin}/api/jobs`))).status, 401)
      assert.equal((yield* serve(new Request("http://localhost:8788/demo"))).status, 403)
    })
  )
)
