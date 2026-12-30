// Build/browser FFI: qualify compiled components with synthetic public data only.

import { createHash } from "node:crypto"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { createRequire } from "node:module"
import { resolve } from "node:path"
import { NodeRuntime } from "@effect/platform-node"
import { chromium, expect } from "@playwright/test"
// Use Vitest’s Chai assertions directly: importing Vitest here conflicts with Playwright’s global matchers.
import { assert } from "chai"
import * as Config from "effect/Config"
import * as Console from "effect/Console"
import * as Effect from "effect/Effect"
import * as Match from "effect/Match"
import * as MutableRef from "effect/MutableRef"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { auditAccessibility } from "../modernization/Axe.ts"

const require = createRequire(resolve("apps/playground-worker/package.json"))
const output = resolve(".toolchain/primitives-browser")
const hash = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex")
declare global {
  interface Window {
    primitiveCsp?: string[]
  }
}

const encode = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown, { space: 2 }))

const main = Effect.gen(function* () {
  yield* Effect.promise(() => mkdir(output, { recursive: true }))

  const { buildFixture } = yield* Effect.promise(
    () => import("../../../playground/tests/fixtures/BuildFixture.ts")
  )

  const { script, css } = yield* Effect.promise(() =>
    buildFixture(resolve("apps/website/tests/ui/Primitives.render.tsx"), resolve(output, "canonical"))
  )

  assert.notMatch(script.toString(), /\bstylex\.(create|defineVars)\s*\(/)

  const inputs = {
    "tests/ui/Primitives.render.tsx": hash(
      yield* Effect.promise(() => readFile(resolve("apps/website/tests/ui/Primitives.render.tsx")))
    )
  }

  const axeScript = yield* Effect.promise(() => readFile(require.resolve("axe-core/axe.min.js")))

  const server = createServer((req, res) => {
    const asset = (type: string, bytes: Uint8Array) => {
      res.setHeader("Content-Type", type)
      res.end(bytes)
    }

    Match.value(req.url).pipe(
      Match.when("/axe.js", () => asset("text/javascript", axeScript)),
      Match.when("/Primitives.js", () => asset("text/javascript", script)),
      Match.when("/Jobs.css", () => asset("text/css", css)),
      Match.orElse(() => {
        res.setHeader("Content-Type", "text/html")

        res.setHeader(
          "Content-Security-Policy",
          "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'"
        )

        res.end(
          '<!doctype html><html lang="en"><head><title>Primitives fixture</title><link rel="stylesheet" href="/Jobs.css"></head><body><main id="fixture"></main><script type="module" src="/Primitives.js"></script></body></html>'
        )
      })
    )
  })

  yield* Effect.acquireRelease(
    Effect.callback<void, Error>((resume) => {
      const fail = (error: Error) => resume(Effect.fail(error))
      server.once("error", fail)

      server.listen(0, "127.0.0.1", () => {
        server.off("error", fail)
        resume(Effect.void)
      })
    }),
    () =>
      Effect.callback<void>((resume) => {
        server.close((error) =>
          resume(Option.match(Option.fromNullishOr(error), { onNone: () => Effect.void, onSome: Effect.die }))
        )

        server.closeAllConnections()
      })
  )

  const address = server.address()
  assert(address && typeof address === "object")

  const path = yield* Config.option(Config.String("UI_CHROMIUM_PATH"))

  const browser = yield* Effect.acquireRelease(
    Effect.promise(() =>
      chromium.launch({
        headless: true,
        ...Option.match(
          Option.filter(path, (value) => value.length > 0),
          { onNone: () => ({}), onSome: (executablePath) => ({ executablePath }) }
        )
      })
    ),
    (instance) => Effect.promise(() => instance.close())
  )

  const browserErrors = MutableRef.make<readonly string[]>([])
  const page = yield* Effect.promise(() => browser.newPage({ viewport: { width: 1280, height: 900 } }))
  page.setDefaultTimeout(5000)

  page.on("pageerror", (error) => {
    MutableRef.update(browserErrors, (messages) => [...messages, error.message])
    process.stderr.write(`Browser error: ${error.message}\n`)
  })

  yield* Effect.promise(() =>
    page.addInitScript(() =>
      document.addEventListener("securitypolicyviolation", (event) => {
        // oxlint-disable-next-line effect-jobs/no-mutation -- Playwright serializes this listener; persist violations on the page for later evaluation.
        window.primitiveCsp = [...(window.primitiveCsp ?? []), event.violatedDirective]
      })
    )
  )

  yield* Effect.promise(() => page.goto(`http://127.0.0.1:${address.port}`))
  const action = page.locator("#action")
  yield* Effect.promise(() => page.getByRole("button", { name: "Native action", exact: true }).click())
  yield* Effect.promise(() => expect(action).toHaveText("refs passed"))
  const native = page.locator("#native-button")
  yield* Effect.promise(() => expect(native).toHaveAttribute("type", "button"))
  yield* Effect.promise(() => expect(native).toHaveAttribute("name", "operation"))
  yield* Effect.promise(() => expect(native).toHaveAttribute("value", "inspect"))
  yield* Effect.promise(() => expect(native).toHaveClass(/caller-button/))
  yield* Effect.promise(() => expect(page.locator("#submits")).toHaveText("0"))
  yield* Effect.promise(() => page.getByRole("button", { name: "Submit", exact: true }).focus())
  yield* Effect.promise(() => page.keyboard.press("Enter"))
  yield* Effect.promise(() => expect(page.locator("#submits")).toHaveText("1"))
  yield* Effect.promise(() => page.getByLabel("Native input").fill("edited"))
  yield* Effect.promise(() => page.getByRole("button", { name: "Reset", exact: true }).click())
  yield* Effect.promise(() => expect(page.getByLabel("Native input")).toHaveValue("original"))
  yield* Effect.promise(() => expect(page.getByRole("button", { name: "Disabled action" })).toBeDisabled())
  yield* Effect.promise(() => page.getByRole("button", { name: "Disabled action" }).dispatchEvent("click"))
  yield* Effect.promise(() => expect(page.locator("#disabled-clicks")).toHaveText("0"))

  const all = page.getByRole("tab", { name: /All jobs\s*120/ })
  const pending = page.getByRole("tab", { name: /Pending\s*32/ })
  yield* Effect.promise(() => all.focus())
  yield* Effect.promise(() => page.keyboard.press("ArrowRight"))
  yield* Effect.promise(() => expect(page.getByRole("tab", { name: "Dead", exact: true })).toBeFocused())
  yield* Effect.promise(() => page.keyboard.press("Enter"))
  yield* Effect.promise(() => expect(page.locator("#activations")).toHaveText("0"))
  yield* Effect.promise(() => page.keyboard.press("ArrowRight"))
  yield* Effect.promise(() => expect(pending).toBeFocused())
  yield* Effect.promise(() => expect(all).toHaveAttribute("aria-selected", "true"))
  yield* Effect.promise(() => expect(page.locator("#activations")).toHaveText("0"))
  yield* Effect.promise(() => page.keyboard.press("Enter"))
  yield* Effect.promise(() => expect(pending).toHaveAttribute("aria-selected", "true"))

  yield* Effect.promise(() =>
    expect(page.getByRole("tabpanel", { name: /Pending/ })).toHaveText("Pending results")
  )

  yield* Effect.promise(() => page.keyboard.press("ArrowRight"))
  yield* Effect.promise(() => expect(all).toBeFocused())
  yield* Effect.promise(() => page.keyboard.press("Space"))
  yield* Effect.promise(() => expect(page.locator("#activations")).toHaveText("2"))

  const list = page.getByRole("tablist", { name: "Job state", exact: true })

  const horizontal = yield* Effect.promise(() =>
    list.evaluate((el) => ({
      wrap: getComputedStyle(el).flexWrap,
      direction: getComputedStyle(el).flexDirection
    }))
  )

  assert.deepEqual(horizontal, { wrap: "wrap", direction: "row" })

  // Constrain the existing consumer to demonstrate actual default wrapping.
  yield* Effect.promise(() =>
    list.evaluate((el) => {
      el.style.setProperty("width", "180px")
    })
  )

  const tops = yield* Effect.promise(() =>
    list.evaluate((el) =>
      Array.from(el.querySelectorAll('[role="tab"]'), (tab) => tab.getBoundingClientRect().top)
    )
  )

  assert(new Set(tops).size > 1)

  yield* Effect.promise(() =>
    list.evaluate((el) => {
      el.style.removeProperty("width")
    })
  )

  yield* Effect.promise(() => page.getByRole("button", { name: "Toggle tabs orientation" }).click())
  yield* Effect.promise(() => expect(list).toHaveAttribute("aria-orientation", "vertical"))

  assert.deepEqual(
    yield* Effect.promise(() =>
      list.evaluate((el) => ({
        wrap: getComputedStyle(el).flexWrap,
        direction: getComputedStyle(el).flexDirection,
        align: getComputedStyle(el).alignItems
      }))
    ),
    { wrap: "wrap", direction: "column", align: "stretch" }
  )

  yield* Effect.promise(() => all.focus())
  yield* Effect.promise(() => page.keyboard.press("End"))
  yield* Effect.promise(() => expect(pending).toBeFocused())
  yield* Effect.promise(() => expect(all).toHaveAttribute("aria-selected", "true"))
  yield* Effect.promise(() => page.keyboard.press("Enter"))
  yield* Effect.promise(() => expect(pending).toHaveAttribute("aria-selected", "true"))
  yield* Effect.promise(() => page.keyboard.press("Home"))
  yield* Effect.promise(() => page.keyboard.press("Enter"))
  yield* Effect.promise(() => expect(all).toHaveAttribute("aria-selected", "true"))
  yield* Effect.promise(() => page.getByRole("button", { name: "Toggle tabs orientation" }).click())

  const trigger = page.getByRole("button", { name: "Exact timestamp", exact: true })
  yield* Effect.promise(() => trigger.focus())
  yield* Effect.promise(() => page.keyboard.press("Enter"))
  yield* Effect.promise(() => expect(page.getByRole("dialog")).toBeVisible())
  yield* Effect.promise(() => expect(page.getByRole("button", { name: "Close timestamp" })).toBeFocused())
  yield* Effect.promise(() => page.keyboard.press("Escape"))
  yield* Effect.promise(() => expect(page.getByRole("dialog")).toHaveCount(0))
  yield* Effect.promise(() => expect(trigger).toBeFocused())
  yield* Effect.promise(() => trigger.click())
  yield* Effect.promise(() => page.getByRole("button", { name: "Close timestamp" }).click())
  yield* Effect.promise(() => expect(action).toHaveText("popover refs passed"))
  yield* Effect.promise(() => expect(trigger).toBeFocused())
  yield* Effect.promise(() => trigger.click())
  yield* Effect.promise(() => page.getByRole("heading", { name: "Shared job controls" }).click())
  yield* Effect.promise(() => expect(page.getByRole("dialog")).toHaveCount(0))

  const nav = page.getByRole("navigation", { name: "Pagination" }).first()
  yield* Effect.promise(() => nav.getByRole("button", { name: "Page 2", exact: true }).focus())
  yield* Effect.promise(() => page.keyboard.press("Enter"))
  yield* Effect.promise(() => expect(action).toHaveText("page 2"))
  yield* Effect.promise(() => nav.getByRole("button", { name: "Next page", exact: true }).click())

  yield* Effect.promise(() =>
    expect(nav.getByRole("button", { name: "Page 3", exact: true })).toHaveAttribute("aria-current", "page")
  )

  yield* Effect.promise(() => expect(action).toHaveText("next"))
  yield* Effect.promise(() => nav.getByRole("button", { name: "Previous page", exact: true }).click())
  yield* Effect.promise(() => expect(action).toHaveText("previous"))
  yield* Effect.promise(() => nav.getByRole("button", { name: "First page", exact: true }).click())
  yield* Effect.promise(() => expect(action).toHaveText("first"))

  yield* Effect.promise(() =>
    expect(nav.getByRole("button", { name: "Previous page", exact: true })).toBeDisabled()
  )

  yield* Effect.promise(() => nav.getByRole("button", { name: "Page 9", exact: true }).click())

  yield* Effect.promise(() =>
    expect(nav.getByRole("button", { name: "Next page", exact: true })).toBeDisabled()
  )

  const sparse = page.locator('[aria-label="Sparse known history"]')

  yield* Effect.promise(() =>
    expect(sparse.getByRole("button", { name: "Page 3", exact: true })).toBeVisible()
  )

  yield* Effect.promise(() =>
    expect(sparse.getByRole("button", { name: "Page 2", exact: true })).toHaveCount(0)
  )

  yield* Effect.promise(() => expect(nav.locator('[aria-label="More pages"]')).toHaveCount(1))
  yield* Effect.promise(() => expect(sparse.locator('[aria-label="More pages"]')).toHaveCount(0))
  yield* Effect.promise(() => page.getByRole("button", { name: "Toggle loading" }).click())
  yield* Effect.promise(() => expect(nav).toHaveAttribute("aria-busy", "true"))

  const buttons = yield* Effect.promise(() => nav.getByRole("button").all())

  yield* Effect.forEach(buttons, (button) => Effect.promise(() => expect(button).toBeDisabled()), {
    discard: true
  })

  const audit = Effect.gen(function* () {
    const violations = yield* Effect.promise(() => auditAccessibility(page))

    assert.deepEqual(violations, [])
  })

  yield* audit
  yield* Effect.promise(() => page.screenshot({ path: resolve(output, "desktop.png"), fullPage: true }))
  yield* Effect.promise(() => page.setViewportSize({ width: 390, height: 844 }))
  yield* Effect.promise(() => trigger.click())
  yield* Effect.promise(() => expect(page.getByRole("dialog")).toBeVisible())
  yield* audit

  assert.strictEqual(
    yield* Effect.promise(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)),
    true
  )

  assert.strictEqual(
    yield* Effect.promise(() => trigger.evaluate((node) => getComputedStyle(node).fontSize)),
    "14px"
  )

  yield* Effect.promise(() => page.screenshot({ path: resolve(output, "mobile.png"), fullPage: true }))
  const csp = yield* Effect.promise(() => page.evaluate(() => window.primitiveCsp ?? []))
  assert.deepEqual(csp, [])
  assert.strictEqual(yield* Effect.promise(() => page.locator("style").count()), 0)

  const touchContext = yield* Effect.promise(() =>
    browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true
    })
  )

  const touch = yield* Effect.promise(() => touchContext.newPage())
  yield* Effect.promise(() => touch.goto(`http://127.0.0.1:${address.port}`))
  yield* Effect.promise(() => touch.getByRole("button", { name: "Exact timestamp", exact: true }).tap())
  yield* Effect.promise(() => expect(touch.getByRole("dialog")).toBeVisible())
  yield* Effect.promise(() => expect(touch.getByRole("dialog")).toBeFocused())

  const bounds = yield* Effect.promise(() =>
    touch.getByRole("button", { name: "Exact timestamp", exact: true }).boundingBox()
  )

  assert(bounds && bounds.height >= 44)
  yield* Effect.promise(() => touch.getByRole("button", { name: "Close timestamp" }).tap())
  yield* Effect.promise(() => expect(touch.getByRole("dialog")).toHaveCount(0))
  yield* Effect.promise(() => touchContext.close())

  const checks = [
    "native Button props/type/ref, Panel ref, submit/reset/disabled semantics",
    "manual controlled tabs: arrow focus includes discoverable disabled tab without action; Enter/Space activate, wrap, real linked panels and global count labels",
    "default horizontal wrapping preserved; vertical column/stretch and manual End/Home activation preserved",
    "Popover keyboard open, dialog naming, refs, Close/Escape restore focus, outside dismissal",
    "Pagination actual known pages/current/ellipsis, native callbacks, first/previous/next bounds and loading disables every control",
    "desktop/mobile WCAG A/AA axe passes, 390px no overflow, body14, extracted CSS, strict CSP with no runtime style tags/violations",
    "real touch context: trigger/close tap, popup initial focus, minimum44px target"
  ]

  const errors = MutableRef.get(browserErrors)
  assert.deepEqual(errors, [])

  const receipt = yield* encode({
    result: "PASS",
    browser: browser.version(),
    inputs,
    cssSha256: hash(css),
    scriptSha256: hash(script),
    compiler: "canonical Vite/StyleX",
    baseUI: "1.9.0",
    react: "19.3.0",
    checks,
    csp,
    errors
  })

  yield* Effect.promise(() => writeFile(resolve(output, "receipt.json"), receipt + "\n"))
  yield* Console.log(yield* encode({ result: "PASS", checks }))
})

NodeRuntime.runMain(Effect.scoped(main))
