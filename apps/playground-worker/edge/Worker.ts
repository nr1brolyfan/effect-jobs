import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Client from "@effect/sql-sqlite-do/SqliteClient"
import * as Db from "drizzle-orm/effect-sqlite-do"
import { Clock, Effect, Layer, Schema } from "effect"
import { Run } from "effect-jobs"
import * as AlchemyJobs from "effect-jobs/alchemy"
import { HttpServerRequest, HttpServerResponse as Response } from "effect/http"
import { headers, page } from "../hosting/Page.js"
import { hostname } from "../hosting/Target.js"
import { read } from "../src/Dashboard.js"
import { migrate } from "../src/persistence/Setup.js"
import { demoWorker, seed, services } from "../src/Storefront.js"

// Separate object class and identity: never attach an alpha.7 worker to a
// legacy demo object's tables or alarm.
class StorefrontDemo extends Cloudflare.DurableObject<StorefrontDemo>()(
  "StorefrontDemo",
  Effect.succeed(
    Effect.gen(function* () {
      const state = yield* Cloudflare.DurableObjectState

      const connection = yield* Layer.build(Client.layer({ storage: state.raw.storage }))
      const db = yield* Db.makeWithDefaults({}).pipe(Effect.provide(connection))

      yield* db.transaction(migrate)

      const installation = yield* AlchemyJobs.durableObject(db, demoWorker, {
        namespace: "demo",
        limit: 6,
        budget: "12 seconds"
      })

      const context = yield* Layer.build(services.pipe(Layer.provide(installation.layer)))
      yield* seed.pipe(Effect.provide(context))

      let minute = 0
      let requests = 0

      return {
        snapshot: Effect.fnUntraced(function* (id: string | null) {
          const now = Math.floor((yield* Clock.currentTimeMillis) / 60000)

          if (minute !== now) {
            minute = now
            requests = 0
          }

          if (++requests > 600) {
            return "limited" as const
          }

          return yield* read(null, id ?? undefined).pipe(
            Effect.provide(context),
            Effect.orElseSucceed(() => null)
          )
        })
      }
    }).pipe(Effect.provide(Cloudflare.DurableObjectCallbacks), Effect.orDie)
  )
) {}

export default Cloudflare.Worker(
  "Dashboard",
  {
    main: import.meta.url,
    compatibility: { date: "2026-10-01" },
    assets: { directory: "../playground/dist" },
    domain: hostname,
    workersDev: { enabled: false, previewsEnabled: false },
    dev: { host: "127.0.0.1", port: 0 }
  },
  Effect.gen(function* () {
    const demos = yield* StorefrontDemo

    return {
      fetch: Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const url = new URL(request.url, `https://${hostname}`)

        if (request.method !== "GET") {
          return Response.empty({ status: 405 })
        }

        if (url.pathname === "/" || url.pathname === "/demo") {
          return Response.text(page, { headers, contentType: "text/html; charset=utf-8" })
        }

        if (url.pathname !== "/api/demo") {
          return Response.empty({ status: 404 })
        }

        const id = url.searchParams.get("id")

        if (id !== null && !Schema.is(Run.Id)(id)) {
          return Response.empty({ status: 400 })
        }

        const snapshot = yield* demos.getByName("public-alpha7").snapshot(id)

        if (snapshot === "limited") {
          return Response.empty({ status: 429 })
        }

        return snapshot ? Response.jsonUnsafe(snapshot, { headers }) : Response.empty({ status: 503 })
      })
    }
  })
)
