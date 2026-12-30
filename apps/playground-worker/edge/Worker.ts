import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Client from "@effect/sql-sqlite-do/SqliteClient"
import * as Db from "drizzle-orm/effect-sqlite-do"
import { Run } from "effect-jobs"
import * as AlchemyJobs from "effect-jobs/alchemy"
import * as Boolean from "effect/Boolean"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as Response from "effect/http/HttpServerResponse"
import * as Layer from "effect/Layer"
import * as Match from "effect/Match"
import * as Ref from "effect/Ref"
import * as Schema from "effect/Schema"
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

      const requestWindow = yield* Ref.make({ minute: 0, requests: 0 })

      return {
        snapshot: Effect.fnUntraced(function* (id: string | null) {
          const now = Math.floor((yield* Clock.currentTimeMillis) / 60000)

          const { requests } = yield* Ref.updateAndGet(requestWindow, (previous) => ({
            minute: now,
            requests: Boolean.match(previous.minute === now, {
              onTrue: () => previous.requests + 1,
              onFalse: () => 1
            })
          }))

          return yield* Boolean.match(requests > 600, {
            onTrue: () => Effect.succeed("limited" as const),
            onFalse: () =>
              read(null, id ?? undefined).pipe(
                Effect.provide(context),
                Effect.orElseSucceed(() => null)
              )
          })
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

        return yield* Match.value(url.pathname).pipe(
          Match.when(
            () => request.method !== "GET",
            () => Effect.succeed(Response.empty({ status: 405 }))
          ),
          Match.when(Match.is("/", "/demo"), () =>
            Effect.succeed(Response.text(page, { headers, contentType: "text/html; charset=utf-8" }))
          ),
          Match.when("/api/demo", () => {
            const id = url.searchParams.get("id")

            return Boolean.match(id !== null && !Schema.is(Run.Id)(id), {
              onTrue: () => Effect.succeed(Response.empty({ status: 400 })),
              onFalse: () =>
                demos
                  .getByName("public-alpha7")
                  .snapshot(id)
                  .pipe(
                    Effect.map((snapshot) =>
                      Match.value(snapshot).pipe(
                        Match.when("limited", () => Response.empty({ status: 429 })),
                        Match.when(null, () => Response.empty({ status: 503 })),
                        Match.orElse((value) => Response.jsonUnsafe(value, { headers }))
                      )
                    )
                  )
            })
          }),
          Match.orElse(() => Effect.succeed(Response.empty({ status: 404 })))
        )
      })
    }
  })
)
