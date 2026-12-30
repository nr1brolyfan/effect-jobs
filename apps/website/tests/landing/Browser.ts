import { readFile } from "node:fs/promises"
import { resolve } from "node:path"
import type { BrowserContext } from "@playwright/test"
import { assert } from "chai"
import * as Array from "effect/Array"
import * as Boolean from "effect/Boolean"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as String from "effect/String"
import { loadSite } from "../../../playground-worker/src/assets/StaticAssets.ts"
import { launch, serve } from "../modernization/FixtureServer.ts"

export const site = resolve("apps/website/dist/site")

// These checks need the exact emitted _headers policy, including its script hashes.
const staticServer = Effect.fnUntraced(function* () {
  const assets = loadSite(site)
  const headers = yield* Effect.promise(() => readFile(resolve(site, "_headers"), "utf8"))
  const policy = Option.getOrUndefined(String.match(headers, /Content-Security-Policy: (.*)/))?.[1]
  assert(policy, "Missing production CSP")

  return yield* Effect.promise(() =>
    serve((request, response) => {
      const path = String.replace(new URL(request.url ?? "/", "http://localhost").pathname, /\/$/, "") || "/"

      Option.match(Option.fromNullishOr(assets.get(path)), {
        onNone: () => {
          response.writeHead(404)
          response.end()
        },
        onSome: (asset) => {
          response.writeHead(200, { "Content-Type": asset[1], "Content-Security-Policy": policy })
          response.end(asset[0])
        }
      })
    })
  )
})

// The hosting build relies on native _redirects instead of HTML redirect pages.
const nativeServer = Effect.fnUntraced(function* (directory: string) {
  const LocalAssets = yield* Effect.promise(() => import("../../hosting/LocalAssets.ts"))
  const worker = LocalAssets.start(directory)

  const ready = yield* Effect.promise(() => worker.ready).pipe(
    Effect.onError(() => Effect.promise(() => worker.dispose()))
  )

  const close = () => worker.dispose()

  return { origin: ready.origin, close }
})

const closeFixture = (close: Effect.Effect<void>) => () =>
  // oxlint-disable-next-line effect-jobs/no-run-effect -- The fixture exposes Promise cleanup to Playwright callers.
  Effect.runPromise(close)

export const start = (directory = site) =>
  // oxlint-disable-next-line effect-jobs/no-run-effect -- Standalone landing scripts consume this Promise API.
  Effect.runPromise(
    Effect.gen(function* () {
      const server = yield* Boolean.match(directory === site, {
        onTrue: () => staticServer(),
        onFalse: () => nativeServer(directory)
      })

      const stop = Effect.promise(() => server.close())
      const browser = yield* Effect.promise(() => launch()).pipe(Effect.onError(() => stop))

      return {
        browser,
        origin: server.origin,
        port: Number(new URL(server.origin).port),
        close: closeFixture(Effect.promise(() => browser.close()).pipe(Effect.ensuring(stop)))
      }
    })
  )

export const initialStatus = (): { status: string; error?: string; serverStopped: boolean } => ({
  status: "FAILED",
  serverStopped: false
})

export interface Violation {
  directive: string
  blocked: string
}

declare global {
  interface Window {
    landingViolations: Violation[]
  }
}

export const observePolicy = (context: BrowserContext) =>
  context.addInitScript(() => {
    // oxlint-disable-next-line effect-jobs/no-mutation -- Playwright installs this collector in the isolated page.
    window.landingViolations = []

    document.addEventListener("securitypolicyviolation", (event) => {
      // oxlint-disable-next-line effect-jobs/no-mutating-method -- Browser events append evidence to the page collector.
      window.landingViolations.push({ directive: event.effectiveDirective, blocked: event.blockedURI })
    })
  })

export const geometry = (node: Element) => {
  const row = node.getBoundingClientRect()
  const flow = node.closest(".worker-flow")?.getBoundingClientRect()

  // oxlint-disable-next-line effect-jobs/no-if -- Serialized Playwright geometry callback cannot import Effect.
  if (!flow) {
    // oxlint-disable-next-line effect-jobs/no-throw -- Reject page evaluation when its required ancestor is absent.
    throw new Error("Missing worker flow")
  }

  return { x: row.x - flow.x, y: row.y - flow.y, width: row.width, height: row.height }
}

export const sameGeometry = (left: ReturnType<typeof geometry>, right: ReturnType<typeof geometry>) => {
  Array.forEach(["x", "y", "width", "height"] as const, (key) => {
    assert(
      Math.abs(left[key] - right[key]) < 0.5,
      Option.getOrUndefined(
        Schema.encodeUnknownOption(Schema.fromJsonString(Schema.Unknown))({ left, right })
      )
    )
  })
}
