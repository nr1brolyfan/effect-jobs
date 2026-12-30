import { NodeRuntime } from "@effect/platform-node"
import * as Array from "effect/Array"
import * as Effect from "effect/Effect"
import * as String from "effect/String"
import { assert } from "vitest"
import { guideAssets } from "../modernization/Guide.ts"

NodeRuntime.runMain(
  Effect.gen(function* () {
    const serve = guideAssets()

    const request = (path: string, method = "GET") =>
      serve(new Request(`http://localhost${path}`, { method }))

    yield* Effect.forEach(
      [
        ["/docs", "Getting Started"],
        ["/docs/operations/production-checklist", "Production checklist"],
        ["/docs/execution/workflow", "Workflow"]
      ] as const,
      ([path, title]) =>
        Effect.gen(function* () {
          const page = request(path)
          assert.strictEqual(page.status, 200)
          assert(String.includes(yield* Effect.promise(() => page.text()), title), path)
          assert.strictEqual(yield* Effect.promise(() => request(path, "HEAD").text()), "")
          assert.strictEqual(request(path, "POST").status, 405)
        })
    )

    Array.forEach(
      [
        "/jobs",
        "/jobs/private",
        "/api/jobs",
        "/api/demo/operator",
        "/api/demo/unknown",
        "/.env",
        "/docs-reference/snippets.json"
      ],
      (path) => {
        assert.strictEqual(request(path).status, 404, path)
      }
    )

    assert.strictEqual(request("/api/demo/jobs", "POST").status, 405)
  })
)
