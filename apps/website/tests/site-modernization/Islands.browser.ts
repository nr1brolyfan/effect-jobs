import { mkdir, writeFile } from "node:fs/promises"
import type { IncomingMessage, ServerResponse } from "node:http"
import { createServer } from "node:http"
import { resolve } from "node:path"
// Finite browser/HTTP FFI. No backend, credentials or external services.
import { NodeRuntime } from "@effect/platform-node"
import { chromium, expect, type Locator } from "@playwright/test"
import { assert } from "chai"
import * as Array from "effect/Array"
import * as Boolean from "effect/Boolean"
import * as Cause from "effect/Cause"
import * as Console from "effect/Console"
import * as Effect from "effect/Effect"
import * as MutableList from "effect/MutableList"
import * as Option from "effect/Option"
import * as Record from "effect/Record"
import * as Ref from "effect/Ref"
import * as Schema from "effect/Schema"
import { createAssets } from "../../../playground-worker/src/assets/StaticAssets.js"

// Expected palette is independent of renderer attributes and StyleX output.
type ConnectionColor = readonly [step: number, color: string]

const palette: Record<string, Record<string, ConnectionColor>> = {
  overview: {
    request: [1, "rgb(100, 170, 255)"],
    save: [2, "rgb(100, 170, 255)"],
    response: [3, "rgb(105, 198, 165)"],
    claim: [4, "rgb(231, 189, 101)"],
    send: [5, "rgb(179, 154, 255)"]
  },
  transaction: { claim: [4, "rgb(231, 189, 101)"] },
  handoff: {
    confirmation: [1, "rgb(179, 154, 255)"],
    invoice: [1, "rgb(231, 189, 101)"],
    delivery: [3, "rgb(105, 198, 165)"]
  }
}

const checkColors = Effect.fnUntraced(function* (
  visual: Locator,
  variant: string,
  step: number,
  enabled: boolean = true
) {
  yield* Effect.promise(() => expect(visual.locator(".jv-wires [style]")).toHaveCount(0))

  const colors = yield* Effect.promise(() =>
    visual.locator("[data-connection]").evaluateAll((nodes) =>
      // oxlint-disable-next-line effecttsgo/prefer-effect-array -- Playwright serializes this DOM callback without module imports.
      nodes.map((node) => {
        const id = node.getAttribute("data-connection")
        const packet = node.parentElement?.querySelector("[data-packet]")
        const rect = packet?.querySelector("rect")
        const label = packet?.querySelector("text")

        // oxlint-disable-next-line effect-jobs/no-if -- Narrow DOM elements inside the isolated Playwright context.
        if (!id || !rect || !label) {
          // oxlint-disable-next-line effect-jobs/no-throw -- Reject the browser evaluation before reading incomplete packet styles.
          throw new Error(`Missing connection or packet elements for ${id ?? "unnamed connection"}`)
        }

        const rectangle = getComputedStyle(rect)
        const text = getComputedStyle(label)
        const wire = getComputedStyle(node)

        return {
          id,
          active: node.getAttribute("data-active"),
          stroke: wire.stroke,
          fill: wire.fill,
          marker: wire.markerEnd,
          packetStroke: rectangle.stroke,
          packetFill: rectangle.fill,
          textFill: text.fill
        }
      })
    )
  )

  const expectedColors = palette[variant]
  assert(expectedColors, `Missing palette for ${variant}`)
  assert.strictEqual(colors.length, Record.keys(expectedColors).length)

  Array.forEach(colors, (color) => {
    const connection: ConnectionColor | undefined = expectedColors[color.id]
    assert(connection, `Unknown connection ${variant}/${color.id}`)
    const [at, expected]: ConnectionColor = connection
    const active: boolean = enabled && step >= at
    assert.strictEqual(color.active, String(active), `${variant}/${color.id} state`)

    assert.strictEqual(
      color.stroke,
      Boolean.match(active, { onTrue: () => expected, onFalse: () => "rgb(100, 107, 119)" }),
      `${variant}/${color.id} computed wire stroke at step ${step}`
    )

    assert.strictEqual(color.fill, "none")
    assert.match(color.marker, /jv-arrow-/)
    assert.strictEqual(color.packetStroke, expected, `${variant}/${color.id} packet border`)
    assert.strictEqual(color.packetFill, "rgb(19, 21, 25)")
    assert.strictEqual(color.textFill, expected, `${variant}/${color.id} packet text`)
  })

  return { variant, step, enabled, colors }
})

const assets = createAssets({
  siteDirectory: resolve("apps/website/dist/site"),
  dashboard: {}
})

const serve = Effect.fnUntraced(function* (request: IncomingMessage, response: ServerResponse) {
  assert(request.url, "Expected a request URL")
  const result = assets(new Request(`http://localhost${request.url}`))
  response.writeHead(result.status, Record.fromEntries(result.headers))
  const body = yield* Effect.promise(() => result.arrayBuffer())
  response.end(Buffer.from(body))
})

const server = createServer((request, response) => {
  serve(request, response).pipe(
    Effect.catchCause((failure) =>
      Effect.sync(() => {
        const cause = Cause.squash(failure)

        response.destroy(
          Option.match(Option.liftPredicate((value: unknown) => value instanceof Error)(cause), {
            onSome: (error) => error,
            onNone: () => new Error("Failed to serve site asset", { cause })
          })
        )
      })
    ),
    // oxlint-disable-next-line effect-jobs/no-run-effect -- Node invokes this HTTP listener independently for each concurrent request.
    Effect.runFork
  )
})

const main = Effect.gen(function* () {
  yield* Effect.acquireRelease(
    Effect.callback<void>((resume) => {
      server.listen(0, "127.0.0.1", () => resume(Effect.void))
    }),
    () =>
      Effect.callback<void>((resume) => {
        server.close((error) =>
          resume(Option.match(Option.fromNullishOr(error), { onNone: () => Effect.void, onSome: Effect.die }))
        )
      })
  )

  const colorChecks = yield* Ref.make<ReadonlyArray<unknown>>([])

  const assertColors = Effect.fnUntraced(function* (...args: Parameters<typeof checkColors>) {
    const check = yield* checkColors(...args)
    yield* Ref.update(colorChecks, Array.append(check))
  })

  const address = server.address()
  assert(address && typeof address !== "string")
  const origin = `http://127.0.0.1:${address.port}`

  const browser = yield* Effect.acquireRelease(
    Effect.promise(() => chromium.launch({ headless: true })),
    (browser) => Effect.promise(() => browser.close())
  )

  const evidence = resolve("apps/website/dist/evidence/site/browser")
  yield* Effect.promise(() => mkdir(evidence, { recursive: true }))
  const page = yield* Effect.promise(() => browser.newPage({ viewport: { width: 1440, height: 1000 } }))
  const errors = MutableList.make<string>()
  page.on("pageerror", (error) => MutableList.append(errors, error.message))
  yield* Effect.promise(() => page.goto(`${origin}/docs`))
  const variants = ["overview", "transaction", "handoff"] as const
  const stages = { overview: 6, transaction: 4, handoff: 5 }
  const packets = { overview: 0, transaction: 3, handoff: 0 }
  const reduced = { overview: 5, transaction: 4, handoff: 5 }

  yield* Effect.forEach(
    variants,
    Effect.fnUntraced(function* (variant: (typeof variants)[number]) {
      const visual = page.locator(`[data-job-visual="${variant}"]`)
      yield* Effect.promise(() => visual.scrollIntoViewIfNeeded())
      yield* Effect.promise(() => expect(visual.locator("[data-action=step]")).toBeVisible())
      yield* Effect.promise(() => expect(visual).toHaveAttribute("data-step", "0"))
    }),
    { discard: true }
  )

  const overview = page.locator('[data-job-visual="overview"]')
  yield* Effect.promise(() => overview.locator("[data-action=step]").click())
  yield* Effect.promise(() => expect(overview).toHaveAttribute("data-step", "1"))
  const transaction = page.locator('[data-job-visual="transaction"]')
  yield* Effect.promise(() => transaction.locator('[data-mode="rollback"]').click())

  yield* Effect.forEach(
    Array.range(1, 4),
    Effect.fnUntraced(function* () {
      yield* Effect.promise(() => transaction.locator("[data-action=step]").click())
    }),
    { discard: true }
  )

  yield* Effect.promise(() => expect(transaction.locator('[data-label="workerState"]')).toHaveText("No job"))
  yield* Effect.promise(() => expect(transaction.locator('[data-label="order"]')).toHaveText("—"))
  yield* Effect.promise(() => expect(transaction.locator('[data-label="job"]')).toHaveText("—"))
  yield* Effect.promise(() => expect(overview).toHaveAttribute("data-step", "1"))

  yield* Effect.promise(() =>
    expect(page.locator('[data-job-visual="handoff"]')).toHaveAttribute("data-step", "0")
  )

  // Stable identities and geometry coexist across independently hydrated islands.
  const markers = yield* Effect.promise(() =>
    page.locator("job-visual marker").evaluateAll((nodes) =>
      // oxlint-disable-next-line effecttsgo/prefer-effect-array -- Playwright serializes this DOM callback without module imports.
      nodes.map((node) => node.id)
    )
  )

  assert.strictEqual(new Set(markers).size, markers.length)

  const geometry = yield* Effect.promise(() =>
    overview.locator("[data-connection]").evaluateAll((nodes) =>
      // oxlint-disable-next-line effecttsgo/prefer-effect-array -- Playwright serializes this DOM callback without module imports.
      nodes.map((node) => {
        // oxlint-disable-next-line effect-jobs/no-if -- Narrow the DOM type before accessing browser-only SVG geometry.
        if (!(node instanceof SVGPathElement)) {
          // oxlint-disable-next-line effect-jobs/no-throw -- Fail the isolated Playwright evaluation on unexpected SVG elements.
          throw new Error("Expected an SVG connection path")
        }

        return { path: node.getAttribute("d"), length: node.getTotalLength() }
      })
    )
  )

  assert(Array.every(geometry, (item) => !!item.path && item.length > 0))
  yield* Effect.promise(() => overview.screenshot({ path: resolve(evidence, "overview.png") }))
  yield* Effect.promise(() => transaction.screenshot({ path: resolve(evidence, "rollback.png") }))

  // Step exercises every active/inactive transition, including rollback suppression.
  yield* Effect.forEach(
    variants,
    Effect.fnUntraced(function* (variant: (typeof variants)[number]) {
      const visual = page.locator(`[data-job-visual="${variant}"]`)

      yield* Effect.promise(() => visual.locator('[data-mode="commit"]').click()).pipe(
        Effect.when(Effect.succeed(variant === "transaction"))
      )

      yield* Effect.promise(() => visual.locator("[data-action=reset]").click())
      yield* assertColors(visual, variant, 0)
      const maximum = stages[variant]

      yield* Effect.forEach(
        Array.range(1, maximum),
        Effect.fnUntraced(function* (step: number) {
          yield* Effect.promise(() => visual.locator("[data-action=step]").click())
          yield* Effect.promise(() => expect(visual).toHaveAttribute("data-step", String(step)))
          yield* assertColors(visual, variant, step)
        }),
        { discard: true }
      )

      yield* Effect.promise(() => visual.screenshot({ path: resolve(evidence, `${variant}-colors.png`) }))

      // Real playback must show a correctly colored moving packet, then active wires.
      yield* Effect.promise(() => visual.locator("[data-action=reset]").click())
      yield* Effect.promise(() => visual.locator("[data-action=play]").click())

      yield* Effect.promise(() => expect(visual).toHaveAttribute("data-step", "3")).pipe(
        Effect.when(Effect.succeed(variant === "transaction"))
      )

      yield* Effect.promise(() =>
        expect
          .poll(() => visual.locator("[data-packet]").first().getAttribute("opacity").then(Number))
          .toBeGreaterThan(0.1)
      )

      yield* assertColors(visual, variant, packets[variant])
      yield* Effect.promise(() => visual.screenshot({ path: resolve(evidence, `${variant}-packet.png`) }))

      // All natural 1.3s stages finish within this bound; no animation clock repair.
      yield* Effect.promise(() =>
        expect(visual).toHaveAttribute("data-step", String(maximum), { timeout: 10000 })
      )

      yield* Effect.promise(() => expect(visual).toHaveAttribute("data-playing", "false"))
      yield* assertColors(visual, variant, maximum)
    }),
    { discard: true }
  )

  yield* Effect.promise(() => transaction.locator('[data-mode="rollback"]').click())

  yield* Effect.forEach(
    Array.range(0, 4),
    Effect.fnUntraced(function* (step: number) {
      yield* Effect.promise(() => transaction.locator("[data-action=step]").click()).pipe(
        Effect.when(Effect.succeed(step > 0))
      )

      yield* assertColors(transaction, "transaction", step, false)
    }),
    { discard: true }
  )

  yield* Effect.promise(() => expect(transaction.locator('[data-label="workerState"]')).toHaveText("No job"))
  yield* Effect.promise(() => transaction.locator("[data-action=reset]").click())
  yield* Effect.promise(() => transaction.locator("[data-action=play]").click())
  yield* Effect.promise(() => expect(transaction).toHaveAttribute("data-step", "4", { timeout: 10_000 }))
  yield* Effect.promise(() => expect(transaction).toHaveAttribute("data-playing", "false"))
  yield* assertColors(transaction, "transaction", 4, false)
  yield* Effect.promise(() => expect(transaction.locator("[data-packet]")).toHaveAttribute("opacity", "0"))
  yield* Effect.promise(() => overview.locator("[data-action=reset]").click())
  yield* Effect.promise(() => overview.locator("[data-action=step]").click())
  yield* Effect.promise(() => page.emulateMedia({ reducedMotion: "reduce" }))
  yield* Effect.promise(() => expect(overview.locator("[data-action=play]")).toBeHidden())
  yield* Effect.promise(() => overview.locator("[data-action=step]").focus())
  yield* Effect.promise(() => page.keyboard.press("Enter"))
  yield* Effect.promise(() => expect(overview).toHaveAttribute("data-step", "2"))
  yield* assertColors(overview, "overview", 2)

  const focus = yield* Effect.promise(() =>
    overview.locator("[data-action=step]").evaluate((node) => getComputedStyle(node).outlineStyle)
  )

  assert.strictEqual(focus, "solid")

  yield* Effect.forEach(
    variants,
    Effect.fnUntraced(function* (variant: (typeof variants)[number]) {
      const visual = page.locator(`[data-job-visual="${variant}"]`)

      yield* Effect.promise(() => visual.locator('[data-mode="commit"]').click()).pipe(
        Effect.when(Effect.succeed(variant === "transaction"))
      )

      yield* Effect.promise(() => visual.locator("[data-action=reset]").click())
      yield* Effect.promise(() => expect(visual.locator("[data-action=play]")).toBeHidden())

      yield* Effect.forEach(
        Array.range(1, reduced[variant]),
        Effect.fnUntraced(function* (step: number) {
          yield* Effect.promise(() => visual.locator("[data-action=step]").click())
          yield* assertColors(visual, variant, step)
        }),
        { discard: true }
      )

      yield* Effect.promise(() => visual.screenshot({ path: resolve(evidence, `${variant}-reduced.png`) }))
    }),
    { discard: true }
  )

  yield* Effect.forEach(
    [390, 320],
    Effect.fnUntraced(function* (width: number) {
      yield* Effect.promise(() => page.setViewportSize({ width, height: 900 }))

      assert(
        yield* Effect.promise(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
      )
    }),
    { discard: true }
  )

  yield* Effect.promise(() => page.screenshot({ path: resolve(evidence, "docs-mobile.png"), fullPage: true }))
  yield* Effect.promise(() => expect(page.locator("style[data-stylex]")).toHaveCount(0))
  assert.deepEqual(MutableList.toArray(errors), [])
  const noJs = yield* Effect.promise(() => browser.newContext({ javaScriptEnabled: false }))
  const staticPage = yield* Effect.promise(() => noJs.newPage())
  yield* Effect.promise(() => staticPage.goto(`${origin}/docs`))

  yield* Effect.promise(() =>
    expect(staticPage.locator('[data-job-visual="overview"] [data-label="jobState"]')).toHaveText("Succeeded")
  )

  yield* Effect.promise(() => expect(staticPage.locator(".jv-controls").first()).toBeHidden())

  yield* Effect.forEach(
    variants,
    Effect.fnUntraced(function* (variant: (typeof variants)[number]) {
      const visual = staticPage.locator(`[data-job-visual="${variant}"]`)
      yield* Effect.promise(() => expect(visual).toHaveAttribute("data-step", "final"))
      yield* Effect.promise(() => expect(visual.locator(".jv-static")).toBeVisible())
      yield* assertColors(visual, variant, 0)
    }),
    { discard: true }
  )

  yield* Effect.promise(() => staticPage.goto(`${origin}/docs/jobs`))
  yield* Effect.promise(() => expect(staticPage).toHaveURL(`${origin}/docs/playground`))
  yield* Effect.promise(() => expect(staticPage.locator("h1")).toHaveText("Local playground"))
  yield* Effect.promise(() => noJs.close())

  const report = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown, { space: 2 }))({
    result: "PASS",
    browser: browser.version(),
    colorChecks: yield* Ref.get(colorChecks),
    checks: [
      "independent registries",
      "rollback",
      "computed wire and packet colors: every Step, Play, commit/rollback, reduced-motion and no-JS",
      "SVG geometry",
      "keyboard",
      "reduced motion",
      "320px",
      "no-JS final diagram",
      "legacy route"
    ]
  })

  yield* Effect.promise(() => writeFile(resolve(evidence, "result.json"), report))

  yield* Console.log(
    "PASS: independent Atom islands, geometry, rollback, keyboard, reduced motion, mobile and no-JS legacy route"
  )
})

NodeRuntime.runMain(Effect.scoped(main))
