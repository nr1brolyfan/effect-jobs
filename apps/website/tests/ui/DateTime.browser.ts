import { createHash } from "node:crypto"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { createRequire } from "node:module"
import { resolve } from "node:path"
import { NodeRuntime } from "@effect/platform-node"
import { chromium, expect, type Locator } from "@playwright/test"
import { assert } from "chai"
import * as Config from "effect/Config"
import * as Console from "effect/Console"
import * as Effect from "effect/Effect"
import * as Match from "effect/Match"
import * as MutableRef from "effect/MutableRef"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { buildFixture } from "../modernization/FixtureServer.ts"

const require = createRequire(resolve("apps/playground-worker/package.json"))
declare global {
  interface Window {
    datetimeCsp?: string[]
  }
}

NodeRuntime.runMain(
  Effect.scoped(
    Effect.gen(function* () {
      assert(
        !process.argv.includes("--before"),
        "Historical snapshots are archived evidence, not current source qualification"
      )

      const output = resolve(".toolchain/datetime-browser/after")
      yield* Effect.promise(() => mkdir(output, { recursive: true }))
      const fixture = yield* Effect.promise(() => buildFixture("apps/website/tests/ui/DateTime.render.tsx"))
      const script = fixture.script

      const css =
        fixture.css.toString() +
        "\nbody{margin:24px;background:#101510;color:#e5eddf;font:14px sans-serif}table{table-layout:fixed;width:100%;max-width:600px}th,td{text-align:left;padding:8px;vertical-align:top}th{font-weight:400}dd{margin:0;max-width:170px}.detail{display:grid;grid-template-columns:110px minmax(0,170px);gap:12px}section{display:flex;flex-direction:column;gap:8px}button{box-sizing:border-box}h1{font-size:20px}"

      assert.notMatch(script.toString(), /\bstylex\.(create|defineVars)\s*\(/)
      assert.match(css, /:focus-visible/)
      assert.match(css, /@media\s*\(pointer:\s*coarse\)/)
      assert.match(css, /min-height:\s*44px/)
      const axeScript = yield* Effect.promise(() => readFile(require.resolve("axe-core/axe.min.js")))

      const errors = MutableRef.make<ReadonlyArray<string>>([])

      const checks = [
        "Enter/Space opens exact local/UTC/ISO; Escape returns focus; outside click preserves outside focus; Tab traversal",
        "null/undefined/invalid/epoch semantics; unrelated default Popover Close retained",
        "390px emulated touch opens/outside dismisses; 44px target; popup/ISO inside viewport"
      ]

      const server = yield* Effect.acquireRelease(
        Effect.sync(() =>
          createServer((req, res) => {
            const asset = (type: string, body: string | Uint8Array) => {
              res.setHeader("Content-Type", type)
              res.end(body)
            }

            Match.value(req.url).pipe(
              Match.when("/axe.js", () => asset("text/javascript", axeScript)),
              Match.when("/DateTime.js", () => asset("text/javascript", script)),
              Match.when("/Jobs.css", () => asset("text/css", css)),
              Match.orElse(() => {
                res.setHeader("Content-Type", "text/html")

                res.setHeader(
                  "Content-Security-Policy",
                  "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'"
                )

                res.end(
                  '<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width,initial-scale=1"><title>DateTime fixture</title><link rel="stylesheet" href="/Jobs.css"></head><body><main id="fixture"></main><script type="module" src="/DateTime.js"></script></body></html>'
                )
              })
            )
          })
        ),
        (listener) =>
          Effect.callback<void>((resume) => {
            listener.close((error) =>
              resume(
                Option.match(Option.fromNullishOr(error), { onNone: () => Effect.void, onSome: Effect.die })
              )
            )
          })
      )

      yield* Effect.callback<void>((resume) => {
        server.listen(0, "127.0.0.1", () => resume(Effect.void))
      })

      const executable = yield* Config.option(Config.String("UI_CHROMIUM_PATH"))

      const browser = yield* Effect.acquireRelease(
        Effect.promise(() =>
          chromium.launch({
            headless: true,
            ...Option.match(
              Option.filter(executable, (path) => path.length > 0),
              { onNone: () => ({}), onSome: (executablePath) => ({ executablePath }) }
            )
          })
        ),
        (browser) => Effect.promise(() => browser.close())
      )

      const context = yield* Effect.promise(() =>
        browser.newContext({
          viewport: { width: 1280, height: 900 },
          timezoneId: "Europe/Warsaw",
          locale: "en-GB"
        })
      )

      const page = yield* Effect.promise(() => context.newPage())
      page.setDefaultTimeout(5000)
      page.on("pageerror", (error) => MutableRef.update(errors, (messages) => [...messages, error.message]))

      yield* Effect.promise(() =>
        page.addInitScript(() =>
          document.addEventListener("securitypolicyviolation", (event) => {
            // oxlint-disable-next-line effect-jobs/no-mutation -- Playwright serializes this listener into the page; expose CSP violations to evaluate.
            window.datetimeCsp = [...(window.datetimeCsp ?? []), event.violatedDirective]
          })
        )
      )

      const address = server.address()
      assert(address && typeof address === "object")
      const url = `http://127.0.0.1:${address.port}`
      yield* Effect.promise(() => page.goto(url))
      const trigger = page.getByRole("button", { name: /^Updated:/ })
      yield* Effect.promise(() => expect(trigger).toBeVisible())

      const measure = (node: Element) => {
        const css = getComputedStyle(node),
          date = node.querySelector("time")?.getBoundingClientRect(),
          hint = node.querySelector("span")?.getBoundingClientRect(),
          container = node.parentElement?.getBoundingClientRect(),
          button = node.getBoundingClientRect()

        return {
          fontWeight: css.fontWeight,
          paddingInlineStart: css.paddingInlineStart,
          paddingInlineEnd: css.paddingInlineEnd,
          buttonRight: button.right,
          hintRight: hint?.right,
          alignItems: css.alignItems,
          alignContent: css.alignContent,
          textAlign: css.textAlign,
          minHeight: css.minHeight,
          width: button.width,
          containerWidth: container?.width,
          containerX: container?.x,
          dateX: date?.x,
          hintX: hint?.x,
          buttonX: button.x
        }
      }

      const geometry = Effect.fnUntraced(function* (locator: Locator) {
        const { buttonRight, hintRight, containerWidth, containerX, dateX, hintX, ...style } =
          yield* Effect.promise(() => locator.evaluate(measure))

        assert(
          hintRight !== undefined &&
            containerWidth !== undefined &&
            containerX !== undefined &&
            dateX !== undefined &&
            hintX !== undefined,
          "Incomplete date/time trigger"
        )

        return { ...style, endInset: buttonRight - hintRight, containerWidth, containerX, dateX, hintX }
      })

      const desktop = yield* geometry(trigger)
      const details = yield* geometry(page.getByRole("button", { name: /^Available:/ }))
      yield* Effect.promise(() => page.screenshot({ path: resolve(output, "desktop.png"), fullPage: true }))
      yield* Effect.promise(() => trigger.focus())

      const focusRing = yield* Effect.promise(() =>
        trigger.evaluate((node) => ({
          style: getComputedStyle(node).outlineStyle,
          width: getComputedStyle(node).outlineWidth
        }))
      )

      yield* Effect.promise(() => page.keyboard.press("Enter"))
      const popup = page.getByRole("dialog", { name: "Updated", exact: true })
      yield* Effect.promise(() => expect(popup).toBeVisible())
      yield* Effect.promise(() => expect(popup).toContainText("02:30:00.123"))
      yield* Effect.promise(() => expect(popup).toContainText("GMT+02:00"))
      yield* Effect.promise(() => expect(popup).toContainText("00:30:00.123"))
      yield* Effect.promise(() => expect(popup).toContainText("2026-10-25T00:30:00.123Z"))

      assert.strictEqual(
        yield* Effect.promise(() => trigger.locator("time").getAttribute("datetime")),
        "2026-10-25T00:30:00.123Z"
      )

      assert.strictEqual(
        yield* Effect.promise(() => popup.getByRole("button", { name: "Close", exact: true }).count()),
        0
      )

      assert.strictEqual(
        yield* Effect.promise(() =>
          popup
            .locator("dd")
            .last()
            .evaluate((node) => getComputedStyle(node).userSelect)
        ),
        "text"
      )

      yield* Effect.promise(() =>
        page.screenshot({ path: resolve(output, "desktop-popup.png"), fullPage: true })
      )

      yield* Effect.promise(() => page.keyboard.press("Escape"))
      yield* Effect.promise(() => expect(popup).toBeHidden())
      yield* Effect.promise(() => expect(trigger).toBeFocused())
      yield* Effect.promise(() => page.keyboard.press("Space"))
      yield* Effect.promise(() => expect(popup).toBeVisible())
      yield* Effect.promise(() => expect(popup).toBeFocused())
      yield* Effect.promise(() => page.keyboard.press("Escape"))
      yield* Effect.promise(() => expect(popup).toBeHidden())
      yield* Effect.promise(() => expect(trigger).toBeFocused())
      yield* Effect.promise(() => page.keyboard.press("Space"))
      yield* Effect.promise(() => expect(popup).toBeVisible())
      yield* Effect.promise(() => expect(popup).toBeFocused())
      yield* Effect.promise(() => page.keyboard.press("Tab"))
      // A nonmodal popover allows Tab to leave; it must not steal that focus back.
      yield* Effect.promise(() => expect(popup).toBeHidden())
      yield* Effect.promise(() => expect(page.getByRole("button", { name: /^Terminal:/ })).toBeFocused())
      yield* Effect.promise(() => trigger.click())
      yield* Effect.promise(() => page.locator("#outside").click())
      yield* Effect.promise(() => expect(popup).toBeHidden())
      yield* Effect.promise(() => expect(page.locator("#outside")).toBeFocused())

      assert.strictEqual(
        yield* Effect.promise(() => page.getByText("Not recorded", { exact: true }).count()),
        2
      )

      assert.strictEqual(
        yield* Effect.promise(() => page.getByText("Invalid timestamp", { exact: true }).count()),
        1
      )

      assert.strictEqual(
        yield* Effect.promise(() =>
          page
            .getByRole("button", { name: /^Epoch:/ })
            .locator("time")
            .getAttribute("datetime")
        ),
        "1970-01-01T00:00:00.000Z"
      )

      yield* Effect.promise(() => page.getByRole("button", { name: "Default popover", exact: true }).click())
      const defaultPopup = page.getByRole("dialog", { name: "Default popup" })
      yield* Effect.promise(() => defaultPopup.getByRole("button", { name: "Close", exact: true }).click())
      yield* Effect.promise(() => expect(defaultPopup).toBeHidden())

      assert.strictEqual(desktop.fontWeight, "400")
      assert.strictEqual(desktop.paddingInlineStart, "8px")
      assert.strictEqual(desktop.paddingInlineEnd, "8px")
      assert.strictEqual(desktop.alignItems, "baseline")
      assert.strictEqual(desktop.alignContent, "center")
      assert(desktop.hintX > desktop.dateX)
      assert(Math.abs(desktop.dateX - desktop.buttonX - 8) < 1)
      assert(Math.abs(desktop.endInset - 8) < 1)
      assert(desktop.width <= desktop.containerWidth)
      assert(Math.abs(details.dateX - details.containerX - 8) < 1)
      assert(details.hintX > details.dateX)
      assert.deepStrictEqual(focusRing, { style: "solid", width: "2px" })

      const touch = yield* Effect.promise(() =>
        browser.newContext({
          viewport: { width: 390, height: 844 },
          isMobile: true,
          hasTouch: true,
          timezoneId: "Europe/Warsaw",
          locale: "en-GB"
        })
      )

      const mobilePage = yield* Effect.promise(() => touch.newPage())

      mobilePage.on("pageerror", (error) =>
        MutableRef.update(errors, (messages) => [...messages, error.message])
      )

      yield* Effect.promise(() => mobilePage.goto(url))
      const mobileTrigger = mobilePage.getByRole("button", { name: /^Updated:/ })
      yield* Effect.promise(() => expect(mobileTrigger).toBeVisible())

      yield* Effect.promise(() =>
        mobilePage.screenshot({ path: resolve(output, "mobile.png"), fullPage: true })
      )

      yield* Effect.promise(() => mobileTrigger.tap())
      const mobilePopup = mobilePage.getByRole("dialog", { name: "Updated", exact: true })
      yield* Effect.promise(() => expect(mobilePopup).toBeVisible())

      const mobile = yield* Effect.promise(() => mobileTrigger.boundingBox()),
        bounds = yield* Effect.promise(() => mobilePopup.boundingBox())

      assert(mobile && bounds)
      assert(mobile.height >= 44)
      const date = yield* Effect.promise(() => mobileTrigger.locator("time").boundingBox())
      assert(date && Math.abs(date.y + date.height / 2 - (mobile.y + mobile.height / 2)) <= 1)
      assert(bounds.x >= 0 && bounds.x + bounds.width <= 390)

      assert(
        yield* Effect.promise(() =>
          mobilePage.evaluate(() => document.documentElement.scrollWidth <= innerWidth)
        )
      )

      yield* Effect.promise(() =>
        mobilePage.screenshot({
          path: resolve(output, "mobile-popup.png"),
          fullPage: true
        })
      )

      yield* Effect.promise(() => mobilePage.locator("#outside").tap())
      yield* Effect.promise(() => expect(mobilePopup).toBeHidden())

      assert.deepStrictEqual(MutableRef.get(errors), [])
      assert.deepStrictEqual(yield* Effect.promise(() => page.evaluate(() => window.datetimeCsp ?? [])), [])
      const hash = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex")

      const receipt = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown, { space: 2 }))({
        result: "PASS",
        source: "canonical Vite; synthetic presentation; real Base UI",
        scriptSha256: hash(script),
        cssSha256: hash(css),
        checks,
        errors: MutableRef.get(errors),
        desktop,
        details,
        focusRing,
        mobile,
        bounds
      })

      yield* Effect.promise(() => writeFile(resolve(output, "receipt.json"), receipt + "\n"))

      yield* Console.log(
        yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))({ result: "PASS", checks })
      )
    })
  )
)
