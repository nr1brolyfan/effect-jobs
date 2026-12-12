// @effect-diagnostics unstableApiUsage:off
import * as Cloudflare from "@alchemy.run/cloudflare"
import { Clock, Config, Effect } from "effect"
import { HttpServerRequest } from "effect/http/HttpServerRequest"
import * as Response from "effect/http/HttpServerResponse"
import { configuration } from "../../src/cloudflare/Configuration.js"
import * as DurableWake from "../../src/cloudflare/DurableWake.js"

class HostedFailure extends Cloudflare.DurableObject<HostedFailure>()(
  "HostedFailure",
  Effect.gen(function* () {
    const state = yield* Cloudflare.DurableObjectState
    return Effect.gen(function* () {
      const wake = yield* DurableWake.make("qualification", (alarm) =>
        Effect.gen(function* () {
          // Fail once. The real retry clears the wake, even if the client disconnects.
          if (yield* state.storage.get<boolean>("failed")) {
            return yield* alarm.clear
          }
          yield* state.storage.put("failed", true)
          return yield* Effect.die(new Error("hosted-private-wake-marker"))
        })
      )
      return {
        start: () =>
          Clock.currentTimeMillis.pipe(
            Effect.flatMap((now) => wake.earlier(now + 100)),
            Effect.orDie
          )
      }
    })
  })
) {}

export default Cloudflare.Worker(
  "Probe",
  Effect.gen(function* () {
    const stage = yield* Config.String("HOSTED_RUN")
    return {
      name: `${stage}-probe`,
      tags: [stage],
      // The bridge also evaluates these props on a cold start. Props' own
      // Config reads are outside Alchemy's automatic init binding capture.
      env: { HOSTED_RUN: stage },
      main: import.meta.url,
      workersDev: { enabled: true, previewsEnabled: false },
      compatibility: { date: "2026-10-12", flags: ["nodejs_compat"] }
    }
  }),
  Effect.gen(function* () {
    const env = yield* configuration
    const token = yield* Config.String("PROBE_TOKEN").pipe(Effect.orDie)
    const failures = yield* HostedFailure
    return {
      fetch: Effect.gen(function* () {
        const request = yield* HttpServerRequest
        if (
          request.method !== "POST" ||
          request.headers.authorization !== `Bearer ${token}`
        ) {
          return Response.empty({ status: 404 })
        }
        const input = JSON.stringify([
          env.PG.connectionString,
          env.ENCRYPTION_KEY,
          env.FINGERPRINT_KEY,
          env.CURSOR_KEY
        ])
        const digest = yield* Effect.promise(() =>
          crypto.subtle.digest("SHA-256", new TextEncoder().encode(input))
        )
        yield* failures.getByName("owned").start()
        return Response.uint8Array(new Uint8Array(digest))
      })
    }
  })
)
