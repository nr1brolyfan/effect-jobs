import { mkdir, writeFile } from "node:fs/promises"
import { resolve } from "node:path"
import { NodeRuntime } from "@effect/platform-node"
import { expect } from "@playwright/test"
import { assert } from "chai"
import * as Arr from "effect/Array"
import * as Boolean from "effect/Boolean"
import * as Console from "effect/Console"
import * as Effect from "effect/Effect"
import * as MutableList from "effect/MutableList"
import * as Record from "effect/Record"
import * as Ref from "effect/Ref"
import * as Schema from "effect/Schema"
import { launch } from "../modernization/FixtureServer.ts"
import { serveGuide } from "../modernization/Guide.ts"

const evidence = resolve("apps/website/dist/evidence/website-favicon/browser")

const dimensionsByName = {
  "favicon.svg": [34],
  "favicon.ico": [16, 32, 48],
  "apple-touch-icon.png": [180]
}

type ImageResult = {
  name: string
  width: number
  height: number
  transparent: number
  minimumAlpha: number
}

const main = Effect.gen(function* () {
  yield* Effect.promise(() => mkdir(evidence, { recursive: true }))

  const routes = yield* Ref.make<
    ReadonlyArray<{ route: string; svg: boolean; ico: boolean; apple: boolean }>
  >([])

  const images = yield* Ref.make<ReadonlyArray<ImageResult>>([])
  const errors = MutableList.make<string>()
  const status = yield* Ref.make("INCOMPLETE")

  const server = yield* Effect.acquireRelease(
    Effect.promise(() => serveGuide()),
    (server) =>
      Effect.gen(function* () {
        yield* Effect.promise(() => server.close())

        const results = {
          status: yield* Ref.get(status),
          routes: yield* Ref.get(routes),
          images: yield* Ref.get(images),
          errors: MutableList.toArray(errors),
          serverStopped: true
        }

        const report = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown, { space: 2 }))(
          results
        )

        yield* Effect.promise(() => writeFile(resolve(evidence, "results.json"), report + "\n"))
        yield* Console.log(yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(results))
      }).pipe(Effect.orDie)
  )

  const origin = server.origin

  const browser = yield* Effect.acquireRelease(
    Effect.promise(() => launch()),
    (browser) => Effect.promise(() => browser.close())
  )

  const page = yield* Effect.promise(() =>
    browser.newPage({ viewport: { width: 1200, height: 800 }, reducedMotion: "reduce" })
  )

  page.on("pageerror", (error) => MutableList.append(errors, error.message))

  yield* Effect.forEach(
    ["/", "/docs", "/docs/start/tutorial"],
    Effect.fnUntraced(function* (route: string) {
      yield* Effect.promise(() => page.goto(origin + route))

      yield* Effect.promise(() => page.waitForURL(/\/docs\/?$/, { waitUntil: "domcontentloaded" })).pipe(
        Effect.when(Effect.succeed(route === "/docs/start/tutorial"))
      )

      yield* Effect.promise(() =>
        expect(page.locator('link[rel~="icon"][href="/favicon.svg"]')).toHaveCount(1)
      )

      yield* Effect.promise(() =>
        expect(page.locator('link[rel~="icon"][href="/favicon.ico"]')).toHaveCount(1)
      )

      yield* Effect.promise(() =>
        expect(page.locator('link[rel="apple-touch-icon"][href="/apple-touch-icon.png"]')).toHaveCount(1)
      )

      yield* Ref.update(routes, Arr.append({ route, svg: true, ico: true, apple: true }))
    }),
    { discard: true }
  )

  yield* Effect.forEach(
    Record.toEntries(dimensionsByName),
    Effect.fnUntraced(function* ([name, dimensions]: readonly [string, number[]]) {
      const pixels = yield* Effect.promise(() =>
        page.evaluate(
          (url) => {
            const image = new Image()
            image.setAttribute("src", url)

            return image.decode().then(() => {
              const canvas = document.createElement("canvas")
              canvas.setAttribute("width", String(image.naturalWidth))
              canvas.setAttribute("height", String(image.naturalHeight))
              const context = canvas.getContext("2d")
              context?.drawImage(image, 0, 0)
              const rgba = context?.getImageData(0, 0, canvas.width, canvas.height).data

              return {
                width: canvas.width,
                height: canvas.height,
                alpha: rgba && Array.from(rgba.filter((_, index) => index % 4 === 3))
              }
            })
          },
          origin + "/" + name
        )
      )

      assert(pixels.alpha, "Missing 2D context for icon inspection")
      const { width, height } = pixels

      const result = {
        name,
        width,
        height,
        ...Arr.reduce(pixels.alpha, { transparent: 0, minimumAlpha: 255 }, (summary, alpha) => {
          assert.isDefined(alpha, "Missing icon pixel alpha")

          return {
            transparent: summary.transparent + Number(alpha === 0),
            minimumAlpha: Math.min(summary.minimumAlpha, alpha)
          }
        })
      }

      assert(Arr.contains(dimensions, result.width))
      assert.strictEqual(result.width, result.height)

      Boolean.match(name === "apple-touch-icon.png", {
        onTrue: () => assert.strictEqual(result.minimumAlpha, 255),
        onFalse: () => assert(result.transparent > 0, "Transparent rounded corners")
      })

      yield* Ref.update(images, Arr.append(result))
    }),
    { discard: true }
  )

  yield* Effect.promise(() => page.goto(origin + "/docs"))
  yield* Effect.promise(() => page.evaluate(() => document.fonts.ready))

  yield* Effect.promise(() =>
    page.locator(".ej-mark").screenshot({ path: resolve(evidence, "header-badge.png") })
  )

  yield* Effect.promise(() =>
    page.evaluate(() => {
      const preview = document.createElement("div")

      preview.setAttribute(
        "style",
        "position:fixed;inset:0;background:#171719;display:flex;align-items:center;justify-content:center;gap:32px;z-index:9999"
      )

      const appendIcon = (name: string) => {
        const image = document.createElement("img")
        image.setAttribute("src", "/" + name)
        image.setAttribute("alt", name)
        image.setAttribute("style", "width:128px;height:128px;object-fit:contain")
        preview.append(image)
      }

      appendIcon("favicon.svg")
      appendIcon("favicon.ico")
      appendIcon("apple-touch-icon.png")
      document.body.append(preview)
    })
  )

  yield* Effect.promise(() =>
    page.locator('img[alt="favicon.svg"]').evaluate((image: HTMLImageElement) => image.decode())
  )

  yield* Effect.promise(() => page.screenshot({ path: resolve(evidence, "icon-formats.png") }))
  assert.deepEqual(MutableList.toArray(errors), [])
  yield* Ref.set(status, "PASS")
})

NodeRuntime.runMain(Effect.scoped(main))
