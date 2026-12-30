import { mkdirSync, writeFileSync } from "node:fs"
import { resolve, join } from "node:path"
import { NodeRuntime } from "@effect/platform-node"
import { chromium, expect } from "@playwright/test"
import { assert } from "chai"
import * as Arr from "effect/Array"
import * as Boolean from "effect/Boolean"
import * as Config from "effect/Config"
import * as Console from "effect/Console"
import * as Effect from "effect/Effect"
import * as MutableRef from "effect/MutableRef"
import * as Schema from "effect/Schema"

const root = resolve(import.meta.dirname, "../../../..")

const label = (figure: import("@playwright/test").Locator, name: string) =>
  figure.locator(`[data-label="${name}"]`)

const step = Effect.fnUntraced(function* (figure: import("@playwright/test").Locator) {
  yield* Effect.promise(() => figure.scrollIntoViewIfNeeded())
  yield* Effect.promise(() => figure.locator("[data-action=step]").click())
})

const reset = (figure: import("@playwright/test").Locator) =>
  Effect.promise(() => figure.locator("[data-action=reset]").click())

const variants = ["overview", "transaction", "handoff"]

const main = Effect.gen(function* () {
  const origin = yield* Config.String("DOCS_CORRECTIONS_URL")
  assert(origin, "Provide the actual local preview origin")

  const output = yield* Config.String("JOB_VISUAL_EVIDENCE").pipe(
    Config.withDefault(join(root, "apps/website/dist/evidence/job-visuals"))
  )

  mkdirSync(output, { recursive: true })

  const receipt = MutableRef.make<
    Record<"screenshots" | "checks" | "pageErrors" | "mutations", readonly string[]>
  >({ screenshots: [], checks: [], pageErrors: [], mutations: [] })

  const record = (key: keyof ReturnType<typeof snapshot>, value: string) => {
    MutableRef.update(receipt, (current) => ({ ...current, [key]: Arr.append(current[key], value) }))
  }

  const snapshot = () => MutableRef.get(receipt)

  const browser = yield* Effect.acquireRelease(
    Effect.promise(() => chromium.launch({ headless: true })),
    (browser) =>
      Effect.gen(function* () {
        yield* Effect.promise(() => browser.close())

        const json = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown, { space: 2 }))(
          snapshot()
        ).pipe(Effect.orDie)

        writeFileSync(join(output, "receipt.json"), json + "\n")
      })
  )

  yield* Effect.forEach([1920, 1440, 1024, 390], (width) =>
    Effect.gen(function* () {
      const page = yield* Effect.promise(() => browser.newPage({ viewport: { width, height: 1000 } }))
      page.on("pageerror", (error) => record("pageErrors", error.message))

      page.on("request", (request) => {
        Boolean.match(request.method() === "GET" || request.method() === "HEAD", {
          onTrue: () => undefined,
          onFalse: () => record("mutations", request.url())
        })
      })

      yield* Effect.promise(() => page.goto(origin + "/docs"))
      yield* Effect.promise(() => page.evaluate(() => document.fonts.ready))
      const overview = page.locator('[data-job-visual="overview"]')
      const transaction = page.locator('[data-job-visual="transaction"]')
      const handoff = page.locator('[data-job-visual="handoff"]')
      yield* Effect.promise(() => overview.scrollIntoViewIfNeeded())
      yield* Effect.promise(() => expect(overview.locator(".jv-controls")).toBeVisible())

      const position = yield* Effect.promise(() =>
        overview.evaluate((element) => {
          const host = element.closest("astro-island") ?? element

          const following = document.evaluate(
            "following-sibling::*[not(self::script or self::style)][1]",
            host,
            null,
            XPathResult.FIRST_ORDERED_NODE_TYPE
          ).singleNodeValue

          return {
            before: host.previousElementSibling?.textContent,
            after: following?.textContent
          }
        })
      )

      assert.include(position.before ?? "", "For local runs")
      assert.include(position.after ?? "", "Keep heavy dependencies out of the API")

      yield* Effect.promise(() => expect(label(overview, "order")).toHaveText("—"))
      yield* Effect.promise(() => expect(label(overview, "jobState")).toHaveText("—"))
      yield* step(overview)

      yield* Effect.promise(() =>
        expect(overview.locator('[data-node="client"] [data-label="response"]')).toHaveText("Waiting for API")
      )

      yield* Effect.promise(() => expect(label(overview, "apiState")).toHaveText("Saving order"))
      yield* Effect.promise(() => expect(label(overview, "jobState")).toHaveText("—"))
      // Both durable records appear at one commit, before the response or external call.
      yield* step(overview)
      yield* Effect.promise(() => expect(label(overview, "order")).toHaveText("#041"))
      yield* Effect.promise(() => expect(label(overview, "jobState")).toHaveText("Queued"))
      yield* Effect.promise(() => expect(label(overview, "response")).not.toHaveText("201 Created"))
      yield* Effect.promise(() => expect(label(overview, "emailState")).toHaveText("—"))
      yield* step(overview)
      yield* Effect.promise(() => expect(label(overview, "response")).toHaveText("201 Created"))
      yield* Effect.promise(() => expect(label(overview, "jobState")).toHaveText("Queued"))
      yield* step(overview)
      yield* Effect.promise(() => expect(label(overview, "jobState")).toHaveText("Running"))
      yield* step(overview)
      yield* Effect.promise(() => expect(label(overview, "emailState")).toHaveText("Sent"))
      yield* step(overview)
      yield* Effect.promise(() => expect(label(overview, "jobState")).toHaveText("Succeeded"))
      yield* Effect.promise(() => expect(overview.locator('[data-node="job"]')).toHaveCount(1))
      yield* Effect.promise(() => expect(overview.locator("[data-action=step]")).toBeDisabled())

      // Uncommitted writes cannot become a worker claim; rollback is not Unknown.
      yield* step(transaction)
      yield* Effect.promise(() => expect(label(transaction, "orderState")).toHaveText(""))
      yield* Effect.promise(() => expect(label(transaction, "job")).toHaveText("—"))
      yield* step(transaction)
      yield* Effect.promise(() => expect(label(transaction, "decision")).toHaveText("Uncommitted"))
      yield* Effect.promise(() => expect(label(transaction, "workerState")).toHaveText("Waiting"))
      yield* step(transaction)
      yield* Effect.promise(() => expect(label(transaction, "decision")).toHaveText("COMMIT"))
      yield* Effect.promise(() => expect(label(transaction, "orderState")).toHaveText("✓"))
      yield* Effect.promise(() => expect(label(transaction, "jobState")).toHaveText("✓"))
      yield* step(transaction)
      yield* Effect.promise(() => expect(label(transaction, "workerState")).toHaveText("Claimed"))
      yield* Effect.promise(() => transaction.locator('[data-mode="rollback"]').focus())
      yield* Effect.promise(() => page.keyboard.press("Space"))
      yield* Effect.promise(() => expect(transaction).toHaveAttribute("data-step", "0"))

      yield* Effect.forEach(Arr.range(1, 4), () => step(transaction))

      yield* Effect.promise(() => expect(label(transaction, "decision")).toHaveText("ROLLBACK"))
      yield* Effect.promise(() => expect(label(transaction, "order")).toHaveText("—"))
      yield* Effect.promise(() => expect(label(transaction, "job")).toHaveText("—"))
      yield* Effect.promise(() => expect(label(transaction, "workerState")).toHaveText("No job"))
      yield* Effect.promise(() => expect(transaction.locator('.jv-wire[data-active="true"]')).toHaveCount(0))

      // Independent slots have no edge between them. Delivery exists only after handoff.
      assert.deepEqual(
        yield* Effect.promise(() =>
          handoff
            .locator(".jv-wire")
            .evaluateAll((paths) => Array.from(paths, (path) => path.dataset["connection"]))
        ),
        ["confirmation", "invoice", "delivery"]
      )

      yield* step(handoff)
      yield* Effect.promise(() => expect(label(handoff, "confirmationState")).toHaveText("Queued"))
      yield* Effect.promise(() => expect(label(handoff, "invoiceState")).toHaveText("Queued"))
      yield* Effect.promise(() => expect(label(handoff, "deliveryState")).toHaveText("—"))
      yield* step(handoff)
      yield* Effect.promise(() => expect(label(handoff, "confirmationState")).toHaveText("Running"))
      yield* Effect.promise(() => expect(label(handoff, "invoiceState")).toHaveText("Running"))
      yield* step(handoff)
      yield* Effect.promise(() => expect(label(handoff, "invoiceState")).toHaveText("Succeeded"))
      yield* Effect.promise(() => expect(label(handoff, "deliveryState")).toHaveText("Queued"))
      yield* step(handoff)
      yield* Effect.promise(() => expect(label(handoff, "deliveryState")).toHaveText("Running"))
      yield* Effect.promise(() => expect(label(handoff, "confirmationState")).toHaveText("Running"))

      yield* Effect.forEach(variants, (variant) =>
        Effect.gen(function* () {
          const figure = page.locator(`[data-job-visual="${variant}"]`)

          const boxes = yield* Effect.promise(() =>
            figure.locator(".jv-node").evaluateAll((nodes) =>
              Array.from(nodes, (node) => {
                const title = node.querySelector("strong")

                return {
                  width: node.getBoundingClientRect().width,
                  font: title && parseFloat(getComputedStyle(title).fontSize)
                }
              })
            )
          )

          Arr.forEach(boxes, (box) => {
            assert.isNotNull(box.font, "Missing job node title")
            assert(box.width >= 110 && box.font >= 12)
          })

          const wires = yield* Effect.promise(() =>
            figure.locator(".jv-wire").evaluateAll((paths) =>
              Array.from(paths, (path) => ({
                longEnough: path instanceof SVGPathElement && path.getTotalLength() > 10,
                data: path.getAttribute("d")
              }))
            )
          )

          Arr.forEach(wires, (wire) => {
            assert(wire.longEnough)
            assert.isNotNull(wire.data)
            assert.notInclude(wire.data, "NaN")
          })

          assert(
            yield* Effect.promise(() =>
              page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)
            )
          )

          const name = `${variant}-${width}.png`
          yield* Effect.promise(() => figure.screenshot({ path: join(output, name) }))
          record("screenshots", name)
        })
      )

      const markerIds = yield* Effect.promise(() =>
        page.locator(".jv-wires marker").evaluateAll((nodes) => Array.from(nodes, (node) => node.id))
      )

      assert.strictEqual(new Set(markerIds).size, 3)

      yield* Effect.gen(function* () {
        yield* Effect.promise(() => page.clock.install())
        yield* reset(overview)
        yield* Effect.promise(() => overview.getByRole("button", { name: "Play", exact: true }).click())
        const packet = overview.locator(".jv-packet").first()
        yield* Effect.promise(() => page.clock.runFor(550))
        yield* Effect.promise(() => expect(packet).toHaveAttribute("opacity", "1"))
        yield* Effect.promise(() => overview.getByRole("button", { name: "Pause", exact: true }).click())
        const frozen = yield* Effect.promise(() => packet.getAttribute("transform"))
        assert(frozen)
        yield* Effect.promise(() => page.clock.runFor(200))
        assert.strictEqual(yield* Effect.promise(() => packet.getAttribute("transform")), frozen)
        yield* Effect.promise(() => expect(packet).toHaveAttribute("opacity", "1"))
        yield* Effect.promise(() => overview.getByRole("button", { name: "Play", exact: true }).click())
        yield* Effect.promise(() => page.clock.runFor(64))
        yield* Effect.promise(() => expect(packet).toHaveAttribute("opacity", "1"))
        assert.notStrictEqual(yield* Effect.promise(() => packet.getAttribute("transform")), frozen)
        yield* Effect.promise(() => page.clock.runFor(8000))
        yield* Effect.promise(() => expect(overview).toHaveAttribute("data-step", "6", { timeout: 12000 }))
        yield* Effect.promise(() => expect(overview).toHaveAttribute("data-playing", "false"))
        yield* Effect.promise(() => overview.getByRole("button", { name: "Replay", exact: true }).click())
        yield* Effect.promise(() => expect(overview).toHaveAttribute("data-step", "0"))
        yield* reset(overview)
        yield* Effect.promise(() => overview.locator("[data-action=step]").focus())
        yield* Effect.promise(() => page.keyboard.press("Enter"))
        yield* Effect.promise(() => expect(overview).toHaveAttribute("data-step", "1"))
        yield* Effect.promise(() => page.emulateMedia({ reducedMotion: "reduce" }))
        yield* Effect.promise(() => expect(overview.locator(".jv-play")).not.toBeVisible())
        yield* step(overview)
        yield* Effect.promise(() => expect(overview).toHaveAttribute("data-step", "2"))

        record(
          "checks",
          "pause preserves visible packet; resume advances from its position; finite playback; replay; keyboard; reduced motion"
        )

        yield* Effect.promise(() => page.emulateMedia({ reducedMotion: "no-preference" }))
        yield* reset(handoff)
        yield* Effect.promise(() => handoff.getByRole("button", { name: "Play", exact: true }).click())
        yield* Effect.promise(() => page.clock.runFor(400))

        yield* Effect.promise(() =>
          expect(handoff.locator(".jv-packet").first()).toHaveAttribute("opacity", "1")
        )

        const island = yield* Effect.promise(() => handoff.elementHandle())
        assert(island)

        const parent = yield* Effect.promise(() => island.evaluateHandle((element) => element.parentElement))

        assert(
          yield* Effect.promise(() => parent.evaluate((element) => element !== null)),
          "Missing island parent"
        )

        const detach = yield* Effect.promise(() =>
          island.evaluate((element) => {
            element.remove()

            return element.querySelector(".jv-packet")?.getAttribute("transform")
          })
        )

        assert(detach !== undefined, "Missing packet after disconnect")
        yield* Effect.promise(() => page.clock.runFor(200))

        assert.strictEqual(
          yield* Effect.promise(() =>
            island.evaluate((element) => element.querySelector(".jv-packet")?.getAttribute("transform"))
          ),
          detach
        )

        yield* Effect.promise(() => parent.evaluate((element, child) => element?.append(child), island))
        yield* Effect.promise(() => expect(handoff).toHaveAttribute("data-step", "0"))
        yield* Effect.promise(() => expect(handoff).toHaveAttribute("data-playing", "false"))
        record("checks", "active playback stops on disconnect and resets on reconnect")
      }).pipe(Effect.when(Effect.succeed(width === 1440)))

      yield* Effect.promise(() => expect(handoff.locator(".jv-wire")).toHaveCount(3))
      yield* Effect.promise(() => expect(handoff.locator(".jv-packet")).toHaveCount(3))
      record("checks", `responsive semantic states ${width}`)
      yield* Effect.promise(() => page.close())
    })
  )

  const noJs = yield* Effect.promise(() =>
    browser.newPage({
      javaScriptEnabled: false,
      viewport: { width: 390, height: 1000 }
    })
  )

  yield* Effect.promise(() => noJs.goto(origin + "/docs"))

  yield* Effect.forEach(variants, (variant) =>
    Effect.gen(function* () {
      const figure = noJs.locator(`[data-job-visual="${variant}"]`)
      yield* Effect.promise(() => expect(figure.locator(".jv-controls")).not.toBeVisible())
      yield* Effect.promise(() => expect(figure.locator(".jv-static")).toBeVisible())

      yield* Effect.promise(() =>
        expect(figure.locator("figure")).toHaveAttribute("aria-label", /Illustration/)
      )

      yield* Effect.promise(() => figure.screenshot({ path: join(output, `${variant}-no-js.png`) }))
    })
  )

  yield* Effect.promise(() => noJs.close())
  assert.deepEqual(snapshot().pageErrors, [])
  assert.deepEqual(snapshot().mutations, [])

  yield* Console.log(
    "PASS: 3 responsive illustrations; commit/rollback, after-commit worker, independent slots/handoff; playback/pause/replay, keyboard, reduced motion, noJS and cleanup; no mutation requests"
  )
})

NodeRuntime.runMain(Effect.scoped(main))
