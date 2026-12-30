import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { BunRuntime } from "@effect/platform-bun"
import * as Boolean from "effect/Boolean"
import * as Effect from "effect/Effect"
import * as String from "effect/String"
import { createAssets } from "../src/assets/StaticAssets.js"
import { preview } from "./Preview.js"

const root = resolve(import.meta.dirname, "../..")
const asset = (name: string) => readFileSync(resolve(root, "playground/dist", name))
const port = Boolean.match(process.argv.includes("--disposable"), { onTrue: () => 0, onFalse: () => 8787 })

BunRuntime.runMain(
  Effect.scoped(
    Effect.gen(function* () {
      const assets = createAssets({
        siteDirectory: resolve(root, "website/dist/site"),
        dashboard: {
          "/Client.js": [asset("Client.js"), "text/javascript"],
          "/Jobs.css": [asset("Jobs.css"), "text/css"]
        }
      })

      // oxlint-disable-next-line effect-jobs/no-run-effect -- Bun.serve requires a promise at the HTTP request boundary.
      const run = Effect.runPromiseWith(yield* Effect.context<never>())

      const server = yield* Effect.acquireRelease(
        Effect.sync(() =>
          Bun.serve({
            hostname: "127.0.0.1",
            port,
            maxRequestBodySize: 2048,
            fetch: () => new Response(null, { status: 503 })
          })
        ),
        (server) => Effect.promise(() => server.stop(true))
      )

      const origin = server.url.origin
      const route = yield* preview(origin, true)

      server.reload({
        fetch(request: Request) {
          const path = new URL(request.url).pathname

          return Boolean.match(path === "/demo" || path === "/jobs" || String.startsWith(path, "/api/"), {
            onTrue: () => run(route(request)),
            onFalse: () => assets(request)
          })
        }
      })

      yield* Effect.log(`Read-only demo: ${origin}/demo · Private sandbox: ${origin}/jobs`)

      return yield* Effect.never
    })
  )
)
