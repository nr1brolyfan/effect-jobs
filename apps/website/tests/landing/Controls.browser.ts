import { mkdir, writeFile } from "node:fs/promises"
import { resolve } from "node:path"
import { NodeRuntime } from "@effect/platform-node"
import { expect, type BrowserContext, type Page, type Locator } from "@playwright/test"
import { assert } from "chai"
import * as Arr from "effect/Array"
import * as Cause from "effect/Cause"
import * as Config from "effect/Config"
import * as Console from "effect/Console"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Match from "effect/Match"
import * as MutableRef from "effect/MutableRef"
import * as Option from "effect/Option"
import * as Ref from "effect/Ref"
import * as Schema from "effect/Schema"
import * as Str from "effect/String"
import * as Browser from "./Browser.ts"

declare global {
  interface Window {
    pendingClockFrames: Set<number>
  }
}

const encodeEvidence = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown, { space: 2 }))

const mainProgram = Effect.gen(function* () {
  const directory = yield* Config.String("LANDING_EVIDENCE_DIRECTORY").pipe(
    Config.withDefault(".toolchain/walkthrough-final")
  )

  const evidence = resolve(directory, "controls-refinement/controls")
  yield* Effect.promise(() => mkdir(evidence, { recursive: true }))
  const errors = MutableRef.make<ReadonlyArray<string>>([])
  const screenshots = yield* Ref.make<ReadonlyArray<string>>([])
  const checks = yield* Ref.make<ReadonlyArray<Record<string, unknown>>>([])
  const videos = yield* Ref.make<ReadonlyArray<{ width: number; path: string }>>([])
  const violations = yield* Ref.make<ReadonlyArray<Browser.Violation>>([])

  const recordPolicy = Effect.fnUntraced(function* (page: Page) {
    const observed = yield* Effect.promise(() => page.evaluate(() => window.landingViolations))
    yield* Ref.update(violations, Arr.appendAll(observed))
  })

  const { geometry: rowGeometry, sameGeometry: same } = Browser

  yield* Effect.acquireUseRelease(
    Effect.promise(() => Browser.start()),
    ({ browser, origin }) =>
      Effect.gen(function* () {
        const prepare = Effect.fnUntraced(function* (context: BrowserContext) {
          yield* Effect.promise(() => Browser.observePolicy(context))

          const page = yield* Effect.promise(() => context.newPage())

          page.on("pageerror", (error) => {
            MutableRef.update(errors, Arr.append(error.message))
          })

          yield* Effect.promise(() => page.goto(origin))
          yield* Effect.promise(() => expect(page.locator(".stage-button")).toHaveCount(9))

          return page
        })

        const shot = Effect.fnUntraced(function* (
          page: Page,
          width: number,
          label: string,
          locator?: Locator
        ) {
          const file = `${width}-${label}.png`

          const path = resolve(evidence, file)

          yield* Effect.promise(() =>
            Option.match(Option.fromNullishOr(locator), {
              onSome: (target) => target.screenshot({ path }),
              onNone: () => page.screenshot({ path, fullPage: true })
            })
          )

          yield* Ref.update(screenshots, Arr.append(file))
        })

        yield* Effect.forEach(
          [1440, 390, 320],
          (width) =>
            Effect.gen(function* () {
              const context = yield* Effect.promise(() =>
                browser.newContext({
                  viewport: { width, height: 1000 },
                  reducedMotion: "reduce",
                  colorScheme: "light"
                })
              )

              const page = yield* prepare(context)
              const main = page.locator("main")
              const tx = page.locator("#transaction")
              const worker = page.locator("#handler")
              const txStage = (phase: number) => tx.locator(`.stage-button[data-stage="${phase}"]`)
              const workStage = (phase: number) => worker.locator(`.stage-button[data-stage="${phase}"]`)

              const remaining = (scene: Locator) =>
                Effect.promise(() => scene.evaluate((node) => Number(node.dataset["remainingMs"])))

              const ratio = (scene: Locator) =>
                Effect.promise(() =>
                  scene
                    .locator(".stage-button[aria-current] .stage-progress")
                    .evaluate((node) => new DOMMatrixReadOnly(getComputedStyle(node).transform).a)
                )

              const assertCleanCode = Effect.fnUntraced(function* () {
                assert(
                  yield* Effect.promise(() =>
                    page.locator(".code-panel .line").evaluateAll((nodes) =>
                      // oxlint-disable-next-line effecttsgo/prefer-effect-array -- Serialized Chromium callbacks cannot import Effect Array.
                      nodes.every(
                        (node) =>
                          getComputedStyle(node).boxShadow === "none" &&
                          getComputedStyle(node).backgroundColor === "rgba(0, 0, 0, 0)"
                      )
                    )
                  )
                )
              })

              yield* Effect.promise(() => expect(main).toHaveAttribute("data-result", "saved"))
              yield* Effect.promise(() => expect(page.locator(".playback:visible")).toHaveCount(0))

              assert(
                yield* Effect.promise(() =>
                  page
                    .locator(".code-panel .line")
                    // oxlint-disable-next-line effecttsgo/prefer-effect-array -- Serialized Chromium callbacks cannot import Effect Array.
                    .evaluateAll((nodes) => nodes.every((node) => getComputedStyle(node).opacity === "1"))
                )
              )

              yield* assertCleanCode()

              yield* Effect.promise(() =>
                expect(page.locator("#shared .file-label")).toHaveText("shared/jobs/orders.ts")
              )

              yield* Effect.promise(() =>
                expect(page.locator("#shared .scene-pair > .code-panel pre")).toContainText("Job.make")
              )

              yield* Effect.promise(() =>
                expect(page.locator("#shared .scene-pair > .code-panel pre")).toContainText(
                  "Schema.NonEmptyString"
                )
              )

              yield* Effect.promise(() =>
                expect(page.locator("#shared .stage-button, #shared [data-code-seek]")).toHaveCount(0)
              )

              yield* Effect.promise(() =>
                expect(worker.getByRole("button", { name: "Inspect: Start worker drain" })).toContainText(
                  "Jobs.drain"
                )
              )

              yield* Effect.promise(() =>
                expect(worker.locator('.worker-code [data-code-seek="0"]').nth(1)).toContainText(
                  "Effect.provide(Worker)"
                )
              )

              yield* shot(page, width, "full")
              yield* Effect.promise(() => page.clock.install())
              // oxlint-disable-next-line effecttsgo/global-date -- Read Playwright's installed page clock inside Chromium.
              const pauseTime = yield* Effect.promise(() => page.evaluate(() => Date.now() + 1000))
              yield* Effect.promise(() => page.clock.pauseAt(pauseTime))

              yield* Effect.promise(() =>
                page.evaluate(() => {
                  // oxlint-disable-next-line effect-jobs/no-mutation -- Instrument Chromium's frame API inside the serialized page callback.
                  window.pendingClockFrames = new Set()
                  const request = window.requestAnimationFrame.bind(window)
                  const cancel = window.cancelAnimationFrame.bind(window)

                  // oxlint-disable-next-line effect-jobs/no-mutation -- Instrument Chromium's frame API inside the serialized page callback.
                  window.requestAnimationFrame = (callback) => {
                    const id = request((now) => {
                      window.pendingClockFrames.delete(id)
                      callback(now)
                    })

                    window.pendingClockFrames.add(id)

                    return id
                  }

                  // oxlint-disable-next-line effect-jobs/no-mutation -- Instrument Chromium's frame API inside the serialized page callback.
                  window.cancelAnimationFrame = (id) => {
                    window.pendingClockFrames.delete(id)
                    cancel(id)
                  }
                })
              )

              yield* Effect.promise(() => page.emulateMedia({ reducedMotion: "no-preference" }))
              yield* Effect.promise(() => txStage(2).click())
              yield* Effect.promise(() => expect(tx).toHaveAttribute("data-phase", "2"))
              yield* Effect.promise(() => expect(txStage(2)).toHaveAttribute("aria-current", "step"))

              yield* Effect.promise(() =>
                expect(tx.locator(".transaction-playback")).toHaveAttribute(
                  "aria-label",
                  "Play commit animation"
                )
              )

              assert.strictEqual(yield* remaining(tx), 2200)
              assert.strictEqual(yield* ratio(tx), 1)
              yield* Effect.promise(() => page.clock.runFor(5000))
              yield* Effect.promise(() => expect(tx).toHaveAttribute("data-phase", "2"))
              yield* Effect.promise(() => expect(workStage(3)).toBeDisabled())

              yield* Effect.promise(() =>
                expect(worker.locator(".stage-track:visible, .stage-button[aria-current]")).toHaveCount(0)
              )

              yield* Effect.promise(() =>
                expect(worker.locator('[aria-live="polite"]')).toHaveText("Waiting for a committed job")
              )

              yield* Effect.promise(() => expect(worker.locator(".received-job")).toBeHidden())
              const insert = tx.getByRole("button", { name: "Inspect: Insert order", exact: true })
              yield* Effect.promise(() => insert.focus())
              yield* Effect.promise(() => page.keyboard.press("Enter"))
              yield* Effect.promise(() => expect(insert).toBeFocused())
              yield* Effect.promise(() => expect(tx).toHaveAttribute("data-phase", "1"))
              yield* Effect.promise(() => expect(tx.locator(".stage-order:visible")).toHaveCount(1))
              yield* Effect.promise(() => expect(tx.locator(".stage-job:visible")).toHaveCount(0))

              const emphasis = yield* Effect.promise(() =>
                tx.locator(".commit-code .line").evaluateAll((nodes) =>
                  // oxlint-disable-next-line effecttsgo/prefer-effect-array -- Serialized Chromium callbacks cannot import Effect Array.
                  nodes.map((node) => ({
                    opacity: Number(getComputedStyle(node).opacity),
                    active: node.dataset["active"] === "true",
                    // oxlint-disable-next-line effecttsgo/prefer-effect-array -- Serialized Chromium callbacks cannot import Effect Array.
                    colors: Array.from(node.querySelectorAll("span[style]")).map(
                      (token) => getComputedStyle(token).color
                    )
                  }))
                )
              )

              assert.strictEqual(emphasis[3]?.opacity, 1)
              assert(emphasis[2] && emphasis[2].opacity < 1 && emphasis[2].opacity >= 0.6)
              assert(new Set(Arr.flatMap(emphasis, (line) => line.colors)).size >= 4)
              yield* assertCleanCode()
              yield* shot(page, width, "source-focus", tx)

              // Selecting/copying text must not seek when the resulting click bubbles.
              const selectedText = yield* Effect.promise(() =>
                tx
                  .locator('.commit-code [data-code-seek="2"]')
                  .first()
                  .evaluate((node) => {
                    const range = document.createRange()
                    range.selectNodeContents(node)
                    const selection = getSelection()

                    selection?.removeAllRanges()
                    selection?.addRange(range)

                    // oxlint-disable-next-line effect-jobs/no-if -- Only dispatch a real DOM click when Chromium supplied a selection.
                    if (selection) {
                      node.dispatchEvent(new MouseEvent("click", { bubbles: true }))
                    }

                    return selection?.toString()
                  })
              )

              assert.isDefined(selectedText, "Selection API unavailable")
              assert(Str.includes(selectedText, "Confirm.submit"))
              yield* Effect.promise(() => expect(tx).toHaveAttribute("data-phase", "1"))

              const cleared = yield* Effect.promise(() =>
                page.evaluate(() => {
                  const selection = getSelection()
                  selection?.removeAllRanges()

                  return Boolean(selection)
                })
              )

              assert(cleared, "Selection API unavailable")

              yield* Effect.promise(() => tx.locator(".transaction-playback").click())
              yield* Effect.promise(() => page.clock.runFor(700))
              const partial = yield* remaining(tx)
              assert(partial > 1430 && partial < 1570, String(partial))
              assert(Math.abs((yield* ratio(tx)) - partial / 2200) < 0.005)
              yield* Effect.promise(() => tx.locator(".transaction-playback").click())
              const paused = yield* remaining(tx)
              yield* Effect.promise(() => page.clock.runFor(4000))
              assert.strictEqual(yield* remaining(tx), paused)
              yield* shot(page, width, "countdown-paused", tx)
              yield* Effect.promise(() => tx.locator(".transaction-playback").click())
              yield* Effect.promise(() => page.clock.runFor(paused - 70))
              yield* Effect.promise(() => expect(tx).toHaveAttribute("data-phase", "1"))
              yield* Effect.promise(() => page.clock.runFor(110))
              yield* Effect.promise(() => expect(tx).toHaveAttribute("data-phase", "2"))
              assert((yield* ratio(tx)) > 0.95)
              yield* Effect.promise(() => txStage(3).click())
              yield* Effect.promise(() => expect(main).toHaveAttribute("data-result", "saved"))
              yield* Effect.promise(() => expect(worker).toHaveAttribute("data-phase", "0"))
              yield* Effect.promise(() => page.clock.runFor(5000))
              yield* Effect.promise(() => expect(worker).toHaveAttribute("data-phase", "0"))
              yield* Effect.promise(() => workStage(1).click())
              yield* Effect.promise(() => expect(worker).toHaveAttribute("data-phase", "1"))
              assert.strictEqual(yield* remaining(worker), 1800)
              assert.strictEqual(yield* ratio(worker), 1)

              yield* Effect.promise(() =>
                expect(worker.locator(".travel-row")).toHaveText("job-7f2order-041")
              )

              yield* Effect.promise(() => worker.locator(".worker-playback").click())
              yield* Effect.promise(() => page.clock.runFor(600))
              const moving = yield* Effect.promise(() => worker.locator(".travel-row").evaluate(rowGeometry))

              const elapsed = yield* Effect.promise(() =>
                worker.evaluate((node) => Number(node.dataset["elapsedMs"]))
              )

              const animationTime = yield* Effect.promise(() =>
                worker.locator(".travel-row").evaluate((node) => node.getAnimations()[0]?.currentTime)
              )

              assert(typeof animationTime === "number")
              assert(Math.abs(animationTime - elapsed) < 1)
              yield* Effect.promise(() => worker.locator(".worker-playback").click())
              const frozen = yield* Effect.promise(() => worker.locator(".travel-row").evaluate(rowGeometry))
              const frozenRemaining = yield* remaining(worker)
              const frozenRatio = yield* ratio(worker)
              yield* Effect.promise(() => page.clock.runFor(3000))
              same(frozen, yield* Effect.promise(() => worker.locator(".travel-row").evaluate(rowGeometry)))
              assert.strictEqual(yield* remaining(worker), frozenRemaining)
              assert.strictEqual(yield* ratio(worker), frozenRatio)
              yield* shot(page, width, "row-and-countdown-paused", worker)

              yield* Effect.gen(function* () {
                yield* Effect.promise(() => page.setViewportSize({ width: 390, height: 1000 }))
                yield* Effect.promise(() => page.clock.runFor(64))

                const resized = yield* Effect.promise(() =>
                  worker.locator(".travel-row").evaluate(rowGeometry)
                )

                yield* Effect.promise(() => page.clock.runFor(600))

                same(
                  resized,
                  yield* Effect.promise(() => worker.locator(".travel-row").evaluate(rowGeometry))
                )

                assert.strictEqual(yield* remaining(worker), frozenRemaining)
                yield* shot(page, width, "paused-mobile-reflow", worker)
                yield* Effect.promise(() => page.setViewportSize({ width, height: 1000 }))
                yield* Effect.promise(() => page.clock.runFor(64))
              }).pipe(Effect.when(Effect.succeed(width === 1440)))

              yield* Effect.promise(() => worker.locator(".worker-playback").click())
              yield* Effect.promise(() => page.clock.runFor(100))

              yield* Effect.promise(() =>
                page.evaluate(() => {
                  Object.defineProperty(document, "hidden", { configurable: true, value: true })
                  document.dispatchEvent(new Event("visibilitychange"))
                })
              )

              yield* Effect.promise(() => expect(worker).toHaveAttribute("data-playing", "false"))
              const hiddenRemaining = yield* remaining(worker)

              const hiddenGeometry = yield* Effect.promise(() =>
                worker.locator(".travel-row").evaluate(rowGeometry)
              )

              yield* Effect.promise(() => page.clock.runFor(4000))
              assert.strictEqual(yield* remaining(worker), hiddenRemaining)

              same(
                hiddenGeometry,
                yield* Effect.promise(() => worker.locator(".travel-row").evaluate(rowGeometry))
              )

              yield* Effect.promise(() =>
                page.evaluate(() => {
                  Object.defineProperty(document, "hidden", { configurable: true, value: false })
                  document.dispatchEvent(new Event("visibilitychange"))
                })
              )

              yield* Effect.promise(() => page.clock.runFor(hiddenRemaining - 70))
              yield* Effect.promise(() => expect(worker).toHaveAttribute("data-phase", "1"))
              yield* Effect.promise(() => page.clock.runFor(110))
              yield* Effect.promise(() => expect(worker).toHaveAttribute("data-phase", "2"))

              yield* Effect.promise(() =>
                expect(worker.locator(".received-job")).toHaveText("job-7f2order-041")
              )

              yield* Effect.promise(() => expect(worker.locator(".stored-job")).toBeVisible())
              assert((yield* ratio(worker)) > 0.95)
              yield* Effect.promise(() => workStage(3).click())
              yield* Effect.promise(() => page.clock.runFor(4000))
              yield* Effect.promise(() => expect(worker).toHaveAttribute("data-phase", "3"))

              assert.notStrictEqual(
                yield* Effect.promise(() =>
                  worker.locator(".adapter-box").evaluate((node) => getComputedStyle(node).borderTopColor)
                ),
                "rgb(181, 164, 209)"
              )

              const send = worker.getByRole("button", { name: "Inspect: Call email adapter" })
              yield* Effect.promise(() => send.focus())
              yield* Effect.promise(() => page.keyboard.press("Space"))
              yield* Effect.promise(() => expect(send).toBeFocused())
              yield* Effect.promise(() => expect(worker).toHaveAttribute("data-phase", "4"))
              yield* Effect.promise(() => expect(worker.locator(".stage-track:visible")).toHaveCount(0))
              yield* shot(page, width, "adapter-code-seek", worker)

              const missing = yield* Effect.promise(() =>
                page.evaluate(
                  (indices: ReadonlyArray<number>) => {
                    const buttons = document.querySelectorAll<HTMLButtonElement>("#handler .stage-button")

                    // oxlint-disable-next-line effecttsgo/prefer-effect-array -- Chromium must dispatch all seeks synchronously in one browser task.
                    return indices.find((index) => {
                      const button = buttons[index]
                      const valid = button instanceof HTMLButtonElement

                      // oxlint-disable-next-line effect-jobs/no-if -- The serialized seek burst must stop synchronously at the first missing button.
                      if (valid) {
                        button.click()
                      }

                      return !valid
                    })
                  },
                  Arr.append(
                    Arr.makeBy(100, (index) => index % 5),
                    1
                  )
                )
              )

              assert.isUndefined(missing, `Missing stage button ${String(missing)}`)

              yield* Effect.promise(() => expect(worker).toHaveAttribute("data-phase", "1"))
              yield* Effect.promise(() => page.clock.runFor(5000))
              yield* Effect.promise(() => expect(worker).toHaveAttribute("data-phase", "1"))
              assert.strictEqual(yield* remaining(worker), 1800)

              assert.strictEqual(
                yield* Effect.promise(() =>
                  worker.locator(".travel-row").evaluate((node) => node.getAnimations().length)
                ),
                1
              )

              assert.strictEqual(yield* Effect.promise(() => page.locator(".worker-playback").count()), 1)
              yield* Effect.promise(() => txStage(0).click())
              yield* Effect.promise(() => expect(main).toHaveAttribute("data-result", "pending"))
              yield* Effect.promise(() => expect(worker.locator(".received-job")).toBeHidden())

              assert.strictEqual(
                yield* Effect.promise(() =>
                  worker.locator(".travel-row").evaluate((node) => node.getAnimations().length)
                ),
                0
              )

              yield* Effect.promise(() =>
                worker
                  .getByRole("button", {
                    name: "Inspect: Run confirmation handler",
                    includeHidden: true
                  })
                  .dispatchEvent("click")
              )

              yield* Effect.promise(() => expect(worker).toHaveAttribute("data-phase", "0"))
              yield* Effect.promise(() => page.getByRole("radio", { name: "Rollback", exact: true }).check())
              yield* Effect.promise(() => page.clock.runFor(7000))
              yield* Effect.promise(() => expect(main).toHaveAttribute("data-result", "rolled-back"))
              yield* Effect.promise(() => expect(page.locator("#rows tbody tr:visible")).toHaveCount(0))
              yield* Effect.promise(() => expect(workStage(4)).toBeDisabled())
              yield* Effect.promise(() => expect(txStage(3)).toHaveText("Rollback"))

              yield* Effect.promise(() =>
                tx.getByRole("button", { name: "Inspect: Rollback after rejection" }).focus()
              )

              yield* Effect.promise(() => page.keyboard.press("Enter"))
              yield* Effect.promise(() => expect(main).toHaveAttribute("data-result", "rolled-back"))
              yield* Effect.promise(() => page.emulateMedia({ reducedMotion: "reduce" }))
              yield* Effect.promise(() => page.getByRole("radio", { name: "Commit", exact: true }).check())
              yield* Effect.promise(() => txStage(1).click())
              yield* Effect.promise(() => page.clock.runFor(5000))
              yield* Effect.promise(() => expect(tx).toHaveAttribute("data-phase", "1"))
              yield* Effect.promise(() => expect(tx.locator(".stage-track:visible")).toHaveCount(0))
              yield* Effect.promise(() => expect(page.locator(".playback:visible")).toHaveCount(0))
              yield* Effect.promise(() => txStage(3).click())
              yield* Effect.promise(() => workStage(3).click())
              yield* Effect.promise(() => expect(worker.locator(".received-job")).toBeVisible())
              yield* Effect.promise(() => workStage(1).click())
              yield* Effect.promise(() => page.clock.runFor(5000))
              yield* Effect.promise(() => expect(worker).toHaveAttribute("data-phase", "1"))
              assert.strictEqual(yield* remaining(worker), 1800)
              yield* shot(page, width, "reduced-manual", worker)

              assert(
                yield* Effect.promise(() =>
                  page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)
                )
              )

              assert(
                yield* Effect.promise(() =>
                  page
                    .locator(".stage-strip, pre")
                    // oxlint-disable-next-line effecttsgo/prefer-effect-array -- Serialized Chromium callbacks cannot import Effect Array.
                    .evaluateAll((nodes) => nodes.every((node) => node.scrollWidth <= node.clientWidth + 1))
                )
              )

              yield* Effect.promise(() =>
                tx.locator("astro-island").evaluate((node) => node.dispatchEvent(new Event("astro:unmount")))
              )

              yield* Effect.promise(() =>
                expect(page.locator(".stage-button, [data-code-seek]")).toHaveCount(0)
              )

              assert.strictEqual(
                yield* Effect.promise(() => page.evaluate(() => window.pendingClockFrames.size)),
                0
              )

              assert.strictEqual(
                yield* Effect.promise(() =>
                  worker.locator(".travel-row").evaluate((node) => node.getAnimations().length)
                ),
                0
              )

              yield* Effect.promise(() => expect(main).toHaveAttribute("data-result", "saved"))
              yield* recordPolicy(page)

              yield* Ref.update(
                checks,
                Arr.append({
                  width,
                  partial,
                  paused,
                  moving,
                  frozen,
                  frozenRemaining,
                  hiddenRemaining,
                  emphasis,
                  deterministicSeeking: true,
                  remainingTimeResume: true,
                  sharedClockGeometry: true,
                  rapidSeeksGated: true,
                  reducedManual: true,
                  keyboardFocusAndSelection: true,
                  cleanup: true
                })
              )

              yield* Effect.promise(() => context.close())
            }),
          { discard: true }
        )

        // Short, real-time recordings: actual draining progress and source/stage seeking.
        yield* Effect.forEach(
          [1440, 390],
          (width) =>
            Effect.gen(function* () {
              const context = yield* Effect.promise(() =>
                browser.newContext({
                  viewport: { width, height: 1000 },
                  reducedMotion: "reduce",
                  recordVideo: { dir: resolve(evidence, "video"), size: { width, height: 1000 } }
                })
              )

              const page = yield* prepare(context)
              yield* Effect.promise(() => page.emulateMedia({ reducedMotion: "no-preference" }))
              const tx = page.locator("#transaction")
              yield* Effect.promise(() => tx.locator('.stage-button[data-stage="2"]').click())
              yield* Effect.promise(() => tx.locator(".transaction-playback").click())
              yield* Effect.promise(() => page.waitForTimeout(850))
              yield* shot(page, width, "real-countdown-draining", tx)
              yield* Effect.promise(() => tx.locator(".transaction-playback").click())
              yield* Effect.promise(() => page.waitForTimeout(400))
              yield* Effect.promise(() => tx.locator('.stage-button[data-stage="3"]').click())
              const worker = page.locator("#handler")
              yield* Effect.promise(() => worker.locator('.stage-button[data-stage="1"]').click())
              yield* Effect.promise(() => worker.locator(".worker-playback").click())
              yield* Effect.promise(() => page.waitForTimeout(650))
              yield* Effect.promise(() => worker.locator(".worker-playback").click())
              yield* shot(page, width, "real-row-progress-paused", worker)

              const handler = worker.getByRole("button", {
                name: "Inspect: Run confirmation handler"
              })

              yield* Effect.promise(() => handler.focus())
              yield* Effect.promise(() => page.keyboard.press("Enter"))
              yield* shot(page, width, "real-source-focused", worker)
              const video = page.video()
              assert(video)
              yield* recordPolicy(page)
              yield* Effect.promise(() => context.close())
              const path = yield* Effect.promise(() => video.path())
              yield* Ref.update(videos, Arr.append({ width, path }))
            }),
          { discard: true }
        )

        yield* Effect.forEach(
          [1440, 390, 320],
          (width) =>
            Effect.gen(function* () {
              const context = yield* Effect.promise(() =>
                browser.newContext({
                  javaScriptEnabled: false,
                  viewport: { width, height: 1000 }
                })
              )

              const page = yield* Effect.promise(() => context.newPage())
              yield* Effect.promise(() => page.goto(origin))

              yield* Effect.promise(() =>
                expect(page.locator(".stage-button, [data-code-seek], .playback:visible")).toHaveCount(0)
              )

              yield* Effect.promise(() => expect(page.locator("#rows tbody tr:visible")).toHaveCount(2))

              assert(
                yield* Effect.promise(() =>
                  page
                    .locator(".code-panel .line")
                    // oxlint-disable-next-line effecttsgo/prefer-effect-array -- Serialized Chromium callbacks cannot import Effect Array.
                    .evaluateAll((nodes) => nodes.every((node) => getComputedStyle(node).opacity === "1"))
                )
              )

              yield* Effect.promise(() => context.close())
            }),
          { discard: true }
        )

        assert.deepEqual(MutableRef.get(errors), [])
        assert.deepEqual(yield* Ref.get(violations), [])
      }),
    (server, exit) =>
      Effect.gen(function* () {
        const chromium = server.browser.version()
        yield* Effect.promise(() => server.close())

        const status = Exit.match(exit, {
          onSuccess: () => ({ status: "PASS" }),
          onFailure: (cause) => ({
            status: "FAILED",
            error: Match.value(Cause.squash(cause)).pipe(
              Match.when(Match.instanceOf(Error), (error) => String(error.stack)),
              Match.orElse(String)
            )
          })
        })

        const json = yield* encodeEvidence({
          port: server.port,
          chromium,
          checks: yield* Ref.get(checks),
          screenshots: yield* Ref.get(screenshots),
          videos: yield* Ref.get(videos),
          errors: MutableRef.get(errors),
          violations: yield* Ref.get(violations),
          ...Browser.initialStatus(),
          ...status,
          serverStopped: true
        }).pipe(Effect.orDie)

        yield* Effect.promise(() => writeFile(resolve(evidence, "controls.json"), json + "\n"))
      })
  )

  yield* Console.log(
    "PASS: stage/code seeking, shared real clock/countdown/geometry, remaining-time pause/resume, causality/gating, rapid seeks, keyboard/selectable syntax, 1440/390/320, reduced-motion/noJS, emitted CSP and cleanup."
  )
})

NodeRuntime.runMain(mainProgram)
