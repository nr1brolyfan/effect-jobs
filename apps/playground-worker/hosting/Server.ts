import { readFile } from "node:fs/promises"
import { resolve } from "node:path"
import { Effect, Exit } from "effect"
import * as Demo from "../src/demo/Http.js"
import * as Event from "../src/execution/Event.js"
import * as Definitions from "../src/scenarios/Definitions.js"
import { response } from "../src/server/HttpDiagnostics.js"
import * as Read from "../src/server/read/HttpRead.js"
import * as Live from "./Live.js"
import * as Runtime from "./Runtime.js"
import * as Target from "./Target.js"

const page =
  '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Effect Jobs · Live demo</title><link rel="stylesheet" href="/Jobs.css"></head><body><main id="jobs"></main><script type="module" src="/Client.js"></script></body></html>'

const headers = {
  "Cache-Control": "no-store",
  "Content-Security-Policy":
    "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self' wss://demo.effect-jobs.dev; img-src 'self' data:; font-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Strict-Transport-Security": "max-age=31536000"
}

const missing = () => response({ code: "not-found" }, 404)
const unavailable = () => response({ code: "unavailable" }, 503)

const asset = (file: string) =>
  Effect.tryPromise(() => readFile(resolve(import.meta.dirname, "../../playground/dist", file)))

export const serve = (config: Event.Config, local = false) =>
  Effect.gen(function* () {
    const js = yield* asset("Client.js")
    const css = yield* asset("Jobs.css")
    const definitions = yield* Definitions.make
    const run = Effect.runPromiseExitWith(yield* Effect.context<never>())
    const live = Live.make()
    const current = Demo.readyCurrent(config.schema)
    let minute = 0
    let count = 0
    let active = 0

    const server = yield* Effect.acquireRelease(
      Effect.sync(() =>
        Bun.serve<Live.Viewer>({
          hostname: "127.0.0.1",
          port: local ? 0 : Target.port,
          development: false,
          maxRequestBodySize: 1024,
          websocket: live.websocket,
          error: unavailable,
          async fetch(request, host) {
            const url = new URL(request.url)
            const origin = local ? `http://127.0.0.1:${host.port}` : `https://${Target.hostname}`
            const expectedHost = local ? `127.0.0.1:${host.port}` : Target.hostname
            const path = url.pathname

            if (
              request.headers.get("host") !== expectedHost ||
              request.url.length > 4096 ||
              (!local && request.headers.get("x-forwarded-proto") !== "https") ||
              (request.method !== "GET" && request.method !== "HEAD")
            ) {
              return missing()
            }

            if (path === "/") {
              return new Response(null, {
                status: 302,
                headers: { ...headers, Location: `/demo${url.search}` }
              })
            }

            if (path === "/demo" || /^\/demo\/jobs\/[^/]+$/u.test(path)) {
              return new Response(page, {
                headers: { ...headers, "Content-Type": "text/html; charset=utf-8" }
              })
            }

            if (path === "/Client.js" || path === "/Jobs.css") {
              const script = path === "/Client.js"

              return new Response(script ? js : css, {
                headers: { ...headers, "Content-Type": script ? "text/javascript" : "text/css" }
              })
            }

            const operation = Demo.reads.get(path)
            const upgrade = path === "/api/demo/changes"

            if (request.method !== "GET" || (!operation && !upgrade && path !== "/api/demo")) {
              return missing()
            }

            if (
              upgrade &&
              (request.headers.get("origin") !== origin ||
                request.headers.get("upgrade")?.toLowerCase() !== "websocket")
            ) {
              return response({ code: "invalid-request" }, 400)
            }

            const now = Math.floor(Date.now() / 60000)

            if (minute !== now) {
              minute = now
              count = 0
            }

            if (++count > 600 || active >= 8) {
              return response({ code: "limit-reached" }, 429)
            }

            active++

            try {
              const read = Effect.gen(function* () {
                const sandbox = yield* current

                if (upgrade) {
                  return sandbox
                }

                return operation ? yield* Read.handle({ sandbox }, request, operation) : response(sandbox)
              })

              const result = await run(
                Event.run(config, Effect.void, read, definitions).pipe(Effect.timeout("8 seconds")),
                { signal: request.signal }
              )

              if (Exit.isFailure(result)) {
                return unavailable()
              }

              if (result.value instanceof Response) {
                return result.value
              }

              if (!host.upgrade(request, { data: { sandbox: result.value, sequence: 0, pendingUntil: 0 } })) {
                return response({ code: "invalid-request" }, 400)
              }
            } finally {
              active--
            }
          }
        })
      ),
      (host) => Effect.promise(() => host.stop(true))
    )

    yield* Runtime.start(config, definitions)

    yield* Effect.gen(function* () {
      yield* Effect.sleep("5 seconds")

      if (live.active()) {
        const result = yield* Effect.exit(
          Event.run(config, Effect.void, current, definitions).pipe(Effect.timeout("2 seconds"))
        )

        live.reconcile(Exit.isSuccess(result) ? result.value : undefined)
      }
    }).pipe(Effect.forever, Effect.forkScoped)

    return server
  })
