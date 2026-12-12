import assert from "node:assert/strict"
import { test } from "vitest"
import { serve } from "./FixtureServer.js"

test("the fixture owns async listener rejection and reports it after closing", async () => {
  const failure = new Error("asset body read failed")
  const server = await serve(async (request, response) => {
    if (request.url === "/broken") {
      await Promise.resolve()
      throw failure
    }
    response.end("fixture body")
  })
  try {
    await assert.rejects(
      fetch(`${server.origin}/broken`, { signal: AbortSignal.timeout(1_000) }),
      TypeError
    )
    const healthy = await fetch(server.origin)
    assert.equal(await healthy.text(), "fixture body")
  } finally {
    await assert.rejects(server.close(), {
      message: "Fixture request failed: GET /broken",
      cause: failure
    })
  }
  await assert.rejects(fetch(server.origin), TypeError)
})
