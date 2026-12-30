import { mkdir, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { resolve } from "node:path"
import { NodeRuntime } from "@effect/platform-node"
import { expect, type Locator } from "@playwright/test"
// Browser/HTTP/filesystem automation is a test-owned foreign-function boundary.
import { assert } from "chai"
import * as Arr from "effect/Array"
import * as Cause from "effect/Cause"
import * as Config from "effect/Config"
import * as Console from "effect/Console"
import * as Effect from "effect/Effect"
import * as MutableList from "effect/MutableList"
import * as Option from "effect/Option"
import * as Ref from "effect/Ref"
import * as Schema from "effect/Schema"
import * as Str from "effect/String"
import { auditAccessibility } from "../modernization/Axe.ts"
import * as Browser from "./Browser.ts"

const require = createRequire(import.meta.url)
const { geometry, sameGeometry } = Browser

const mainProgram = Effect.gen(function* () {
  const evidence = resolve(
    yield* Config.String("LANDING_EVIDENCE_DIRECTORY").pipe(
      Config.withDefault(".toolchain/walkthrough-final")
    )
  )

  yield* Effect.promise(() => mkdir(evidence, { recursive: true }))

  const result = yield* Effect.acquireUseRelease(
    Effect.promise(() => Browser.start()),
    ({ browser, port, origin: base }) =>
      Effect.gen(function* () {
        const screenshots = yield* Ref.make<ReadonlyArray<string>>([])
        const pageErrors = MutableList.make<string>()

        const runs = yield* Effect.forEach(
          [1440, 390],
          Effect.fnUntraced(function* (width) {
            const context = yield* Effect.promise(() =>
              browser.newContext({
                viewport: { width, height: 1000 },
                colorScheme: "light",
                reducedMotion: "reduce",
                recordVideo: { dir: resolve(evidence, "video"), size: { width, height: 1000 } }
              })
            )

            const page = yield* Effect.promise(() => context.newPage())

            yield* Effect.promise(() =>
              page.route(base + "/axe.js", (route) =>
                route.fulfill({
                  path: require.resolve("axe-core/axe.min.js"),
                  contentType: "text/javascript"
                })
              )
            )

            page.on("pageerror", (error) => {
              MutableList.append(pageErrors, error.message)
            })

            yield* Effect.promise(() => page.goto(base))

            yield* Effect.promise(() =>
              expect(page.getByRole("radio", { name: "Commit", exact: true })).toBeChecked()
            )

            const tx = page.locator("#transaction")
            const worker = page.locator("#handler")
            const main = page.locator("main")

            const shot = Effect.fnUntraced(function* (name: string, locator?: Locator) {
              const path = `${width}-${name}.png`

              yield* Option.match(Option.fromNullishOr(locator), {
                onSome: (target) =>
                  Effect.promise(() => target.screenshot({ path: resolve(evidence, path) })),
                onNone: () =>
                  Effect.promise(() => page.screenshot({ path: resolve(evidence, path), fullPage: true }))
              })

              yield* Ref.update(screenshots, Arr.append(path))
            })

            yield* Effect.promise(() => page.keyboard.press("Tab"))
            yield* Effect.promise(() => expect(page.locator(".skip")).toBeFocused())
            yield* Effect.promise(() => page.keyboard.press("Enter"))
            yield* Effect.promise(() => page.locator("h1").click())
            yield* Effect.promise(() => page.evaluate(() => scrollTo(0, 0)))
            yield* Effect.promise(() => expect(main).toHaveAttribute("data-result", "saved"))
            yield* Effect.promise(() => expect(tx.locator(".commit-path")).toBeVisible())
            yield* Effect.promise(() => expect(tx.locator(".rollback-path")).toBeHidden())
            yield* Effect.promise(() => expect(page.locator(".playback:visible")).toHaveCount(0))
            yield* shot("full")
            yield* Effect.promise(() => page.screenshot({ path: resolve(evidence, `${width}-hero.png`) }))
            yield* Ref.update(screenshots, Arr.append(`${width}-hero.png`))
            yield* shot("tables", page.locator("#rows"))
            yield* shot("shared", page.locator("#shared"))
            // Reduced motion keeps the selector useful, but switches directly to truthful results.
            yield* Effect.promise(() => page.getByRole("radio", { name: "Rollback", exact: true }).check())
            yield* Effect.promise(() => expect(main).toHaveAttribute("data-result", "rolled-back"))
            yield* Effect.promise(() => expect(page.locator("#rows tbody tr:visible")).toHaveCount(0))
            yield* Effect.promise(() => expect(worker.locator(".received-job")).toBeHidden())
            yield* shot("reduced-rollback", tx)
            yield* Effect.promise(() => page.getByRole("radio", { name: "Commit", exact: true }).check())
            yield* Effect.promise(() => expect(main).toHaveAttribute("data-result", "saved"))
            const shared = page.locator("#shared .scene-pair > .code-panel pre")
            yield* Effect.promise(() => expect(shared).toBeVisible())
            yield* Effect.promise(() => expect(shared).toContainText("export const Confirm"))

            yield* Effect.forEach(
              ["Job.make", 'queue: "orders"', "Schema.Struct", "orderId: Schema.NonEmptyString"],
              Effect.fnUntraced(function* (symbol) {
                yield* Effect.promise(() => expect(shared).toContainText(symbol))
              })
            )

            yield* Effect.forEach(
              [
                ["Application / API setup", "Jobs.client(Confirm)"],
                ["Worker setup", "const Store = Postgres.layer(db)"]
              ] as const,
              Effect.fnUntraced(function* ([name, binding]) {
                const excerpt = page.getByRole("heading", { name, exact: true }).locator("..").locator("pre")
                yield* Effect.promise(() => expect(excerpt).toContainText("import { Confirm }"))
                yield* Effect.promise(() => expect(excerpt).toContainText(binding))
              })
            )

            const overflow = Effect.gen(function* () {
              assert(
                yield* Effect.promise(() =>
                  page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)
                )
              )

              const fits = yield* Effect.promise(() =>
                page
                  .locator("pre, table, .job-row")
                  .evaluateAll((nodes) =>
                    Array.from(nodes, (node) => node.scrollWidth <= node.clientWidth + 1)
                  )
              )

              assert(Arr.every(fits, (fit) => fit))
            })

            yield* overflow

            assert.strictEqual(
              yield* Effect.promise(() =>
                page.locator("body").evaluate((node) => getComputedStyle(node).backgroundColor)
              ),
              "rgb(23, 23, 25)"
            )

            const colors = yield* Effect.promise(() =>
              page
                .locator(".code-panel, .transaction-compare, .database, .worker-box, .adapter-box")
                .evaluateAll((nodes) => Array.from(nodes, (node) => getComputedStyle(node).backgroundColor))
            )

            assert(
              Arr.every(colors, (color) =>
                Option.exists(Str.match(color, /\d+/g), (rgb) =>
                  Arr.every(Arr.take(rgb, 3), (value) => Number(value) < 65)
                )
              )
            )

            const sizes = yield* Effect.promise(() =>
              page
                .locator("pre")
                .evaluateAll((nodes) =>
                  Array.from(nodes, (node) => parseFloat(getComputedStyle(node).fontSize))
                )
            )

            assert(Arr.every(sizes, (size) => size >= 14))

            const layouts = yield* Effect.promise(() =>
              page.locator("#rows table").evaluateAll((nodes) =>
                Array.from(nodes, (table) => ({
                  headers: Array.from(
                    table.querySelectorAll("thead th"),
                    (cell) => cell.getBoundingClientRect().bottom
                  ),
                  cells: Array.from(
                    table.querySelectorAll("tbody td"),
                    (cell) => cell.getBoundingClientRect().top
                  )
                }))
              )
            )

            const tables = Arr.map(layouts, ({ headers, cells }) => {
              const [first] = cells
              const [header] = headers
              assert(first !== undefined && header !== undefined, "Expected table cells and headers")

              return {
                columns: cells.length,
                horizontal: Arr.every(cells, (top) => Math.abs(top - first) < 1),
                below: first >= header - 1
              }
            })

            assert(Arr.every(tables, (table) => table.columns === 3 && table.horizontal && table.below))

            const activeLines = Effect.fnUntraced(function* (selector: string) {
              const active = yield* Effect.promise(() =>
                tx
                  .locator(selector)
                  .evaluateAll((nodes) =>
                    Array.from(nodes, (node) => node.getAttribute("data-active") === "true")
                  )
              )

              return Arr.filter(Arr.range(1, active.length), (line) => active[line - 1] === true)
            })

            yield* Effect.promise(() => tx.scrollIntoViewIfNeeded())
            yield* Effect.promise(() => page.emulateMedia({ reducedMotion: "no-preference" }))
            yield* Effect.promise(() => tx.locator(".transaction-playback").click())

            const transaction = yield* Effect.forEach(
              [0, 1, 2, 3],
              Effect.fnUntraced(function* (phase) {
                yield* Effect.promise(() =>
                  expect(tx).toHaveAttribute("data-phase", String(phase), { timeout: 5000 })
                )

                yield* Effect.promise(() => expect(tx.locator(".branch:visible")).toHaveCount(1))
                yield* Effect.promise(() => expect(tx.locator(".rollback-path")).toBeHidden())

                const counts = {
                  phase,
                  order: yield* Effect.promise(() => tx.locator(".stage-order:visible").count()),
                  job: yield* Effect.promise(() => tx.locator(".stage-job:visible").count()),
                  empty: yield* Effect.promise(() => tx.locator(".empty-tx:visible").count())
                }

                assert.deepEqual(counts, {
                  phase,
                  order: Number(phase > 0),
                  job: Number(phase >= 2),
                  empty: Number(phase === 0)
                })

                yield* Effect.gen(function* () {
                  yield* Effect.promise(() => expect(main).toHaveAttribute("data-result", "pending"))
                  yield* Effect.promise(() => expect(page.locator("#rows tbody tr:visible")).toHaveCount(0))
                  yield* Effect.promise(() => expect(worker.locator(".stored-job")).toBeHidden())
                  yield* Effect.promise(() => expect(worker.locator(".received-job")).toBeHidden())
                  yield* Effect.promise(() => expect(worker.locator(".worker-playback")).toBeHidden())
                  yield* Effect.promise(() => expect(worker).toHaveAttribute("data-phase", "0"))
                }).pipe(Effect.when(Effect.succeed(phase < 3)))

                const highlights = yield* activeLines(".commit-code .line")

                assert.deepEqual(highlights, [[2], [4], [6, 7, 8, 9], [10, 11]][phase])

                yield* shot(`commit-${phase}`, tx)

                yield* Effect.gen(function* () {
                  yield* Effect.promise(() =>
                    expect(tx).toHaveAttribute("data-phase", String(phase + 1), {
                      timeout: 5000
                    })
                  )
                }).pipe(Effect.when(Effect.succeed(phase < 3)))

                return counts
              })
            )

            yield* Effect.promise(() => expect(main).toHaveAttribute("data-result", "saved"))
            yield* Effect.promise(() => expect(page.locator("#rows tbody tr:visible")).toHaveCount(2))
            // Reset only the worker via a motion preference change; capture real-time phases.
            yield* Effect.promise(() => worker.locator(".worker-outcome").scrollIntoViewIfNeeded())
            yield* Effect.promise(() => page.emulateMedia({ reducedMotion: "reduce" }))
            yield* Effect.promise(() => page.emulateMedia({ reducedMotion: "no-preference" }))
            yield* Effect.promise(() => expect(worker).toHaveAttribute("data-phase", "0"))

            const border = (selector: string) =>
              Effect.promise(() =>
                worker.locator(selector).evaluate((node) => getComputedStyle(node).borderTopColor)
              )

            assert.strictEqual(yield* border(".worker-box"), "rgb(181, 164, 209)")
            assert.notStrictEqual(yield* border(".flow-database"), "rgb(181, 164, 209)")
            assert.notStrictEqual(yield* border(".adapter-box"), "rgb(181, 164, 209)")
            yield* Effect.promise(() => expect(worker.locator(".received-job")).toBeHidden())
            yield* shot("worker-start", worker)
            yield* Effect.promise(() => expect(worker).toHaveAttribute("data-phase", "1", { timeout: 5000 }))
            yield* Effect.promise(() => page.waitForTimeout(450))
            const movingBefore = yield* Effect.promise(() => worker.locator(".travel-row").evaluate(geometry))
            yield* Effect.promise(() => expect(worker.locator(".travel-row")).toContainText("job-7f2"))
            yield* Effect.promise(() => expect(worker.locator(".travel-row")).toContainText("order-041"))
            yield* Effect.promise(() => worker.locator(".worker-playback").click())

            yield* Effect.promise(() =>
              expect(worker.locator(".worker-playback")).toHaveAttribute("data-playing", "false")
            )

            const frozen = yield* Effect.promise(() => worker.locator(".travel-row").evaluate(geometry))
            yield* Effect.promise(() => page.waitForTimeout(700))

            sameGeometry(
              frozen,
              yield* Effect.promise(() => worker.locator(".travel-row").evaluate(geometry))
            )

            const source = yield* Effect.promise(() => worker.locator(".stored-job").evaluate(geometry))
            const target = yield* Effect.promise(() => worker.locator(".received-job").evaluate(geometry))
            assert(frozen.y > source.y && frozen.y < target.y)
            yield* shot("row-mid-flight-paused", worker)
            yield* Effect.promise(() => expect(worker.locator(".stored-job")).toBeVisible())

            yield* Effect.promise(() =>
              expect(worker.locator(".storage-state")).toHaveText("Claimed · still stored", {
                useInnerText: true
              })
            )

            yield* Effect.promise(() => worker.locator(".worker-playback").click())
            yield* Effect.promise(() => expect(worker).toHaveAttribute("data-phase", "2", { timeout: 5000 }))

            yield* Effect.promise(() =>
              expect(worker.locator(".received-job")).toHaveText("job-7f2order-041")
            )

            yield* Effect.promise(() => expect(worker.locator(".received-job")).toBeVisible())
            yield* Effect.promise(() => expect(worker.locator(".stored-job")).toBeVisible())
            assert.notStrictEqual(yield* border(".adapter-box"), "rgb(181, 164, 209)")
            yield* shot("row-received", worker)
            yield* Effect.promise(() => expect(worker).toHaveAttribute("data-phase", "3", { timeout: 5000 }))

            yield* Effect.promise(() =>
              expect(worker.locator(".handler-state")).toHaveText("Confirming order-041", {
                useInnerText: true
              })
            )

            assert.strictEqual(yield* border(".handler-operation"), "rgb(181, 164, 209)")
            assert.notStrictEqual(yield* border(".adapter-box"), "rgb(181, 164, 209)")
            yield* shot("handler-running", worker)
            yield* Effect.promise(() => expect(worker).toHaveAttribute("data-phase", "4", { timeout: 5000 }))
            assert.strictEqual(yield* border(".adapter-box"), "rgb(181, 164, 209)")
            yield* shot("adapter-called", worker)
            yield* Effect.promise(() => page.waitForTimeout(2400))
            yield* Effect.promise(() => expect(worker).toHaveAttribute("data-phase", "4"))

            // Native radio keys switch the only path and reset every downstream result.
            const commitRadio = page.getByRole("radio", { name: "Commit", exact: true })
            yield* Effect.promise(() => commitRadio.focus())
            yield* Effect.promise(() => page.keyboard.press("ArrowRight"))

            yield* Effect.promise(() =>
              expect(page.getByRole("radio", { name: "Rollback", exact: true })).toBeChecked()
            )

            yield* Effect.promise(() => expect(main).toHaveAttribute("data-outcome", "rollback"))
            yield* Effect.promise(() => expect(tx).toHaveAttribute("data-phase", "0"))

            yield* Effect.forEach(
              [0, 1, 2, 3],
              Effect.fnUntraced(function* (phase) {
                yield* Effect.promise(() =>
                  expect(tx).toHaveAttribute("data-phase", String(phase), { timeout: 5000 })
                )

                yield* Effect.promise(() => expect(tx.locator(".commit-path")).toBeHidden())
                yield* Effect.promise(() => expect(tx.locator(".branch:visible")).toHaveCount(1))
                yield* Effect.promise(() => expect(tx.locator(".rollback-code")).toBeVisible())
                yield* Effect.promise(() => expect(page.locator("#rows tbody tr:visible")).toHaveCount(0))
                yield* Effect.promise(() => expect(worker.locator(".received-job")).toBeHidden())

                const highlights = yield* activeLines(".rollback-code .line")

                assert.deepEqual(highlights, [[2], [4], [5, 6, 7, 8], [9, 10, 11]][phase])
                yield* shot(`rollback-${phase}`, tx)

                yield* Effect.gen(function* () {
                  yield* Effect.promise(() =>
                    expect(tx).toHaveAttribute("data-phase", String(phase + 1), {
                      timeout: 5000
                    })
                  )
                }).pipe(Effect.when(Effect.succeed(phase < 3)))
              })
            )

            yield* Effect.promise(() => expect(main).toHaveAttribute("data-result", "rolled-back"))
            yield* Effect.promise(() => expect(tx.locator(".rollback-path .row-chip:visible")).toHaveCount(0))

            yield* Effect.promise(() =>
              expect(tx.locator(".transaction-status")).toHaveText(
                "Rollback confirmed. Neither row was saved. No job to process.",
                { useInnerText: true }
              )
            )

            yield* shot("rollback-tables", page.locator("#rows"))
            yield* shot("rollback-worker", worker)

            const selectorAxe = Arr.map(
              yield* Effect.promise(() => auditAccessibility(page)),
              (finding) => finding.id
            )

            assert.deepEqual(selectorAxe, [])
            yield* Effect.promise(() => page.waitForTimeout(2400))
            yield* Effect.promise(() => expect(worker).toHaveAttribute("data-phase", "0"))
            yield* Effect.promise(() => expect(worker.locator(".worker-playback")).toBeHidden())
            // Replay preserves the selected rollback. Keyboard pause holds BEGIN.
            yield* Effect.promise(() => tx.locator(".transaction-playback").focus())
            yield* Effect.promise(() => page.keyboard.press("Enter"))
            yield* Effect.promise(() => expect(tx).toHaveAttribute("data-phase", "0"))
            yield* Effect.promise(() => expect(main).toHaveAttribute("data-outcome", "rollback"))
            yield* Effect.promise(() => page.keyboard.press("Enter"))
            yield* Effect.promise(() => page.waitForTimeout(2400))
            yield* Effect.promise(() => expect(tx).toHaveAttribute("data-phase", "0"))

            assert.strictEqual(
              yield* Effect.promise(() =>
                tx.locator(".transaction-playback").evaluate((node) => getComputedStyle(node).outlineStyle)
              ),
              "solid"
            )

            yield* Effect.promise(() => expect(page.locator("#rows tbody tr:visible")).toHaveCount(0))
            yield* Effect.promise(() => commitRadio.focus())
            yield* Effect.promise(() => page.keyboard.press("Space"))
            yield* Effect.promise(() => expect(main).toHaveAttribute("data-outcome", "commit"))
            yield* Effect.promise(() => page.emulateMedia({ reducedMotion: "reduce" }))
            yield* Effect.promise(() => expect(main).toHaveAttribute("data-result", "saved"))

            // Mid-flight lifetime checks: document hidden, offscreen, detached, unmount.
            yield* Effect.promise(() => worker.locator(".worker-outcome").scrollIntoViewIfNeeded())
            yield* Effect.promise(() => page.emulateMedia({ reducedMotion: "no-preference" }))
            yield* Effect.promise(() => expect(worker).toHaveAttribute("data-phase", "1", { timeout: 5000 }))
            yield* Effect.promise(() => page.waitForTimeout(250))

            yield* Effect.promise(() =>
              page.evaluate(() => {
                Object.defineProperty(document, "hidden", { configurable: true, value: true })
                document.dispatchEvent(new Event("visibilitychange"))
              })
            )

            yield* Effect.promise(() => expect(worker).toHaveAttribute("data-playing", "false"))
            const hidden = yield* Effect.promise(() => worker.locator(".travel-row").evaluate(geometry))
            yield* Effect.promise(() => page.waitForTimeout(450))

            sameGeometry(
              hidden,
              yield* Effect.promise(() => worker.locator(".travel-row").evaluate(geometry))
            )

            yield* Effect.promise(() =>
              page.evaluate(() => {
                Object.defineProperty(document, "hidden", { configurable: true, value: false })
                document.dispatchEvent(new Event("visibilitychange"))
              })
            )

            yield* Effect.promise(() => page.evaluate(() => scrollTo({ top: 0, behavior: "instant" })))
            yield* Effect.promise(() => expect(worker).toHaveAttribute("data-playing", "false"))
            yield* Effect.promise(() => expect(worker).toHaveAttribute("data-phase", "1"))
            const offscreen = yield* Effect.promise(() => worker.locator(".travel-row").evaluate(geometry))
            yield* Effect.promise(() => page.waitForTimeout(450))

            sameGeometry(
              offscreen,
              yield* Effect.promise(() => worker.locator(".travel-row").evaluate(geometry))
            )

            const detachedWorker = yield* Effect.promise(() => page.$("#handler"))
            assert(detachedWorker, "Missing #handler")
            yield* Effect.promise(() => detachedWorker.evaluate((node) => node.remove()))
            yield* Effect.promise(() => page.waitForTimeout(450))

            assert.strictEqual(
              yield* Effect.promise(() => detachedWorker.evaluate((node) => node.getAttribute("data-phase"))),
              "1"
            )

            assert(
              yield* Effect.promise(() =>
                page.evaluate((node) => {
                  const shared = document.getElementById("shared")
                  shared?.before(node)

                  return Boolean(shared)
                }, detachedWorker)
              ),
              "Missing #shared"
            )

            yield* Effect.promise(() => detachedWorker.dispose())

            // Replaying the transaction cancels even an in-flight copy, not just its timer.
            yield* Effect.promise(() => tx.locator(".transaction-playback").click())
            yield* Effect.promise(() => expect(tx).toHaveAttribute("data-phase", "0"))
            yield* Effect.promise(() => expect(main).toHaveAttribute("data-result", "pending"))
            yield* Effect.promise(() => expect(worker).toHaveAttribute("data-phase", "0"))
            yield* Effect.promise(() => expect(worker.locator(".received-job")).toBeHidden())

            assert.strictEqual(
              yield* Effect.promise(() =>
                worker.locator(".travel-row").evaluate((node) => node.getAnimations().length)
              ),
              0
            )

            yield* Effect.promise(() => expect(page.locator("#rows tbody tr:visible")).toHaveCount(0))
            yield* Effect.promise(() => page.getByRole("radio", { name: "Rollback", exact: true }).check())
            yield* Effect.promise(() => expect(main).toHaveAttribute("data-outcome", "rollback"))
            yield* Effect.promise(() => expect(worker.locator(".worker-playback")).toBeHidden())

            yield* Effect.promise(() =>
              tx.locator("astro-island").evaluate((node) => node.dispatchEvent(new Event("astro:unmount")))
            )

            yield* Effect.promise(() => expect(page.locator(".playback")).toHaveCount(0))
            yield* Effect.promise(() => expect(main).toHaveAttribute("data-result", "saved"))
            yield* Effect.promise(() => expect(worker).toHaveAttribute("data-phase", "4"))

            assert.strictEqual(
              yield* Effect.promise(() =>
                worker.locator(".travel-row").evaluate((node) => node.getAnimations().length)
              ),
              0
            )

            // Resetting the static source emphasis may finish its existing 1s color fade.
            yield* Effect.promise(() => page.waitForTimeout(1200))

            const states = yield* Effect.promise(() =>
              page.evaluate(() => Array.from(document.getAnimations(), (animation) => animation.playState))
            )

            assert.strictEqual(Arr.filter(states, (state) => state === "running").length, 0)

            yield* overflow

            const axe = yield* Effect.promise(() => auditAccessibility(page))

            assert.deepEqual(axe, [])

            const check = {
              width,
              transaction,
              tables,
              movingBefore,
              frozen,
              source,
              target,
              onlyWorkerInitial: true,
              fullRowMotion: true,
              pauseFreezesGeometry: true,
              causalHandlerAdapter: true,
              rollbackNoRowsOrWork: true,
              selectedReplay: true,
              keyboardSelector: true,
              reducedMotion: true,
              noOverflow: true,
              hiddenOffscreenDetachedUnmount: true,
              finite: true,
              axe: "PASS"
            }

            const video = page.video()
            assert(video)
            yield* Effect.promise(() => context.close())

            return { check, video: { width, path: yield* Effect.promise(() => video.path()) } }
          })
        )

        const noJS = [1440, 768, 390]

        yield* Effect.forEach(
          noJS,
          Effect.fnUntraced(function* (width) {
            const context = yield* Effect.promise(() =>
              browser.newContext({
                javaScriptEnabled: false,
                viewport: { width, height: 1000 },
                colorScheme: "light"
              })
            )

            const page = yield* Effect.promise(() => context.newPage())
            yield* Effect.promise(() => page.goto(base))
            yield* Effect.promise(() => expect(page.locator("#transaction .commit-path")).toBeVisible())
            yield* Effect.promise(() => expect(page.locator("#transaction .rollback-path")).toBeHidden())
            yield* Effect.promise(() => expect(page.locator("#rows tbody tr:visible")).toHaveCount(2))

            yield* Effect.promise(() =>
              expect(page.locator(".outcome-selector:visible, .playback:visible")).toHaveCount(0)
            )

            yield* Effect.promise(() => expect(page.locator("#handler .received-job")).toBeVisible())

            assert(
              yield* Effect.promise(() =>
                page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)
              )
            )

            yield* Effect.promise(() =>
              page.screenshot({
                path: resolve(evidence, `${width}-no-js.png`),
                fullPage: true
              })
            )

            yield* Ref.update(screenshots, Arr.append(`${width}-no-js.png`))
            yield* Effect.promise(() => context.close())
          })
        )

        const errors = MutableList.toArray(pageErrors)
        assert.deepEqual(errors, [])

        return {
          status: "PASS",
          chromium: browser.version(),
          port,
          checks: Arr.map(runs, (run) => run.check),
          screenshots: yield* Ref.get(screenshots),
          videos: Arr.map(runs, (run) => run.video),
          noJS,

          errors
        }
      }).pipe(
        Effect.onError((cause) =>
          Effect.promise(() => writeFile(resolve(evidence, "browser-error.txt"), Cause.pretty(cause)))
        )
      ),
    (server) => Effect.promise(() => server.close())
  )

  const json = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown, { space: 2 }))({
    ...result,
    serverStoppedOnExit: true
  })

  yield* Effect.promise(() => writeFile(resolve(evidence, "browser.json"), json))

  yield* Console.log(
    "PASS: default commit and single-path selector, selected rollback replay/no downstream rows or work, full-row motion with both IDs, geometry-frozen pause/lifetimes, causal worker/handler/adapter, 1440/390 real-time screenshots/video, 768 reflow, noJS/reduced-motion/keyboard/axe/cleanup."
  )
})

NodeRuntime.runMain(mainProgram)
