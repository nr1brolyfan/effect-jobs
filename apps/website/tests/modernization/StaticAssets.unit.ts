import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import { expect } from "vitest"
import { createAssets } from "../../../playground-worker/src/assets/StaticAssets.js"

it.live("static serving keeps dashboard policy, reserves APIs and serves docs with no database", () =>
  Effect.acquireUseRelease(
    Effect.promise(() => mkdtemp(join(tmpdir(), "effect-jobs-site-"))),
    (directory) =>
      Effect.gen(function* () {
        yield* Effect.promise(() => mkdir(join(directory, "docs")))
        yield* Effect.promise(() => mkdir(join(directory, "api")))
        yield* Effect.promise(() => writeFile(join(directory, "docs/index.html"), "<h1>Static docs</h1>"))
        yield* Effect.promise(() => writeFile(join(directory, "index.html"), "<h1>Landing</h1>"))
        yield* Effect.promise(() => writeFile(join(directory, "api/private.html"), "never served"))
        yield* Effect.promise(() => writeFile(join(directory, "jobs.html"), "never served"))

        const fetch = createAssets({
          siteDirectory: directory,
          dashboard: {
            "/demo": ["Read only", "text/html"],
            "/Client.js": ["dashboard", "text/javascript"]
          }
        })

        const request = (path: string, method = "GET") =>
          fetch(new Request("http://localhost" + path, { method }))

        expect(yield* Effect.promise(() => request("/").text())).toBe("<h1>Landing</h1>")
        expect(yield* Effect.promise(() => request("/docs").text())).toBe("<h1>Static docs</h1>")
        expect(yield* Effect.promise(() => request("/docs/").text())).toBe("<h1>Static docs</h1>")
        expect(yield* Effect.promise(() => request("/docs", "HEAD").text())).toBe("")
        expect(request("/docs", "POST").status).toBe(405)
        expect(request("/api/private").status).toBe(404)
        expect(request("/jobs").status).toBe(404)
        expect(request("/jobs.html").status).toBe(404)
        expect(request("/api").status).toBe(404)
        expect(request("/demo.html").status).toBe(404)
        expect(request("/missing").status).toBe(404)
        expect(yield* Effect.promise(() => request("/demo").text())).toBe("Read only")

        expect(request("/Client.js").headers.get("Content-Security-Policy") ?? "").toMatch(
          /script-src 'self'/
        )

        expect(request("/docs").headers.get("Content-Security-Policy") ?? "").toMatch(/object-src 'none'/)
        expect(request("/.env").status).toBe(404)
      }),
    (directory) => Effect.promise(() => rm(directory, { recursive: true, force: true }))
  )
)
