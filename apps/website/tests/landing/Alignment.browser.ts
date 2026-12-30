import { readFile, mkdir, writeFile } from "node:fs/promises"
import { basename, resolve } from "node:path"
import { NodeRuntime } from "@effect/platform-node"
import { expect, type Locator } from "@playwright/test"
// Portable default: normal dependencies + dist/site (or allowed native builddir).
// No task baseline or historical image is required. Optional owner evidence mode:
// DOCS_ALIGNMENT_PRESERVATION_MANIFEST=/path/approved.json (see Preservation.ts).
// DOCS_ALIGNMENT_EVIDENCE_DIRECTORY redirects reports only, never served inputs.
// Use Vitest’s standalone Chai assertions: the Vitest runner conflicts with Playwright’s matcher registry.
import { assert } from "chai"
import * as A from "effect/Array"
import * as B from "effect/Boolean"
import * as Cause from "effect/Cause"
import * as Config from "effect/Config"
import * as Console from "effect/Console"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as MutableList from "effect/MutableList"
import * as Option from "effect/Option"
import * as Ref from "effect/Ref"
import * as Schema from "effect/Schema"
import * as Str from "effect/String"
import * as Browser from "./Browser.ts"
import * as Preservation from "./Preservation.ts"
import * as SharedStyles from "./SharedStyles.ts"

const typography = (node: Element) => {
  const style = getComputedStyle(node)

  return {
    font: style.fontFamily,
    size: style.fontSize,
    lineHeight: style.lineHeight,
    color: style.color,
    background: style.backgroundColor,
    radius: style.borderBottomRightRadius,
    border: style.borderBottomColor
  }
}

const writeReport = Effect.fnUntraced(function* (path: string, data: unknown) {
  const json = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown, { space: 2 }))(data)
  yield* Effect.promise(() => writeFile(path, json + "\n"))
})

const readTokens = Effect.fnUntraced(function* (locator: Locator) {
  const raw = yield* Effect.promise(() =>
    locator.evaluateAll((nodes) =>
      // oxlint-disable-next-line effecttsgo/prefer-effect-array -- Playwright serializes this DOM projection without imports.
      nodes.map((node) => ({ text: node.textContent, color: getComputedStyle(node).color }))
    )
  )

  return A.filter(
    A.map(raw, (token) => ({ ...token, text: Str.trim(token.text) })),
    (token) => token.text.length > 0
  )
})

const checkFonts = Effect.fnUntraced(function* (locator: Locator) {
  const sizes = yield* Effect.promise(() =>
    locator.evaluateAll((nodes) =>
      // oxlint-disable-next-line effecttsgo/prefer-effect-array -- The browser must read computed styles before serialization.
      nodes.map((node) => getComputedStyle(node).fontSize)
    )
  )

  assert(A.every(sizes, (size) => parseFloat(size) >= 14))
})

const main = Effect.gen(function* () {
  const output = resolve(
    yield* Config.String("DOCS_ALIGNMENT_BUILD_DIRECTORY").pipe(Config.withDefault(Browser.site))
  )

  assert(A.contains([Browser.site, resolve("apps/website/dist/hosting/client")], output))
  const before = A.contains(process.argv, "--before")

  const docsEvidence = resolve(
    yield* Config.String("DOCS_EVIDENCE_DIRECTORY").pipe(
      Config.withDefault(
        B.match(output === Browser.site, {
          onTrue: () => ".toolchain/walkthrough-final/f1-correction",
          onFalse: () => ".toolchain/docs-landing-alignment/native-styles"
        })
      )
    ),
    B.match(before, { onTrue: () => "before", onFalse: () => "after" })
  )

  const evidence = resolve(
    yield* Config.String("DOCS_ALIGNMENT_EVIDENCE_DIRECTORY").pipe(
      Config.withDefault(".toolchain/docs-landing-alignment")
    ),
    B.match(Str.endsWith(output, "/client"), { onTrue: () => "native-browser", onFalse: () => "browser" })
  )

  yield* Effect.promise(() => mkdir(evidence, { recursive: true }))
  yield* Effect.promise(() => mkdir(docsEvidence, { recursive: true }))
  const manifest = yield* Config.option(Config.String("DOCS_ALIGNMENT_PRESERVATION_MANIFEST"))

  assert(
    !before || Option.isNone(manifest),
    "Historical stylesheet reproduction is separate from preservation"
  )

  const preservation = yield* Effect.forEach(Option.toArray(manifest), (path) =>
    Effect.promise(() => Preservation.readOwnerPreservation(path))
  ).pipe(Effect.map(A.head))

  const ownerScreenshots = yield* Ref.make<
    Array<Awaited<ReturnType<typeof Preservation.compareOwnerLanding>>>
  >([])

  const indexSha256 = SharedStyles.sha(yield* Effect.promise(() => readFile(resolve(output, "index.html"))))
  const errors = MutableList.make<string>()

  const results = yield* Ref.make({
    output,
    scope: "portable docs and current-page landing style comparison",
    landing: new Array<Record<string, unknown>>(),
    routes: new Array<Record<string, unknown>>(),
    styleComparison: new Array<Record<string, unknown>>(),
    screenshots: new Array<string>(),
    violations: new Array<Browser.Violation>()
  })

  const checks = yield* Ref.make<
    Array<
      Awaited<ReturnType<typeof SharedStyles.inspect>> & {
        width: number
        path: string
        routes: string[]
        searchUnderEmittedCsp: boolean
      }
    >
  >([])

  const widths = [1440, 390, 320] as const

  yield* Effect.acquireUseRelease(
    Effect.promise(() => Browser.start(output)),
    ({ browser, origin }) =>
      Effect.gen(function* () {
        yield* Effect.forEach(
          A.filter(widths, (width) => !before || width !== 320),
          Effect.fnUntraced(function* (width: (typeof widths)[number]) {
            const context = yield* Effect.promise(() =>
              browser.newContext({
                viewport: { width, height: 1000 },
                colorScheme: "light",
                reducedMotion: "reduce"
              })
            )

            yield* Effect.promise(() => Browser.observePolicy(context))

            const page = yield* Effect.promise(() => context.newPage())
            page.on("pageerror", (error) => MutableList.append(errors, error.message))

            page.on("console", (message) =>
              B.match(message.type() === "error", {
                onTrue: () => MutableList.append(errors, message.text()),
                onFalse: () => undefined
              })
            )

            const shot = Effect.fnUntraced(function* (
              label: string,
              locator?: Locator | null,
              fullPage: boolean = true
            ) {
              const name = `${width}-${label}.png`
              const path = resolve(evidence, name)

              yield* Option.match(Option.fromNullishOr(locator), {
                onSome: (target) => Effect.promise(() => target.screenshot({ path })),
                onNone: () => Effect.promise(() => page.screenshot({ path, fullPage }))
              })

              yield* Ref.update(results, (r) => ({ ...r, screenshots: A.append(r.screenshots, name) }))
            })

            const overflow = Effect.fnUntraced(function* () {
              assert(
                yield* Effect.promise(() =>
                  page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)
                )
              )
            })

            const openMenu = () =>
              Effect.when(
                Effect.gen(function* () {
                  const toggle = page.getByRole("button", { name: /menu/i })
                  const expanded = yield* Effect.promise(() => toggle.getAttribute("aria-expanded"))

                  yield* Effect.when(
                    Effect.promise(() => toggle.click()),
                    Effect.succeed(expanded !== "true")
                  )
                }),
                Effect.succeed(width < 800)
              )

            const collectViolations = Effect.gen(function* () {
              const violations = yield* Effect.promise(() => page.evaluate(() => window.landingViolations))
              yield* Ref.update(results, (r) => ({ ...r, violations: A.appendAll(r.violations, violations) }))
            })

            yield* B.match(before, {
              onTrue: () =>
                Effect.gen(function* () {
                  yield* Effect.promise(() => page.goto(origin + "/docs"))

                  const check = yield* Effect.promise(() =>
                    SharedStyles.inspect(page, output, resolve(docsEvidence, `${width}-docs.png`), true)
                  )

                  yield* Ref.update(
                    checks,
                    A.append({ ...check, width, path: "/docs", routes: [], searchUnderEmittedCsp: false })
                  )

                  yield* Effect.promise(() =>
                    page.screenshot({ path: resolve(docsEvidence, `${width}-docs.png`), fullPage: true })
                  )

                  yield* collectViolations
                }),
              onFalse: () =>
                Effect.gen(function* () {
                  yield* Effect.promise(() => page.goto(origin))
                  yield* Effect.promise(() => expect(page.locator(".stage-button")).toHaveCount(9))
                  yield* Effect.promise(() => page.evaluate(() => document.fonts.ready))

                  const landing = {
                    width,
                    body: yield* Effect.promise(() => page.locator("body").evaluate(typography)),
                    heading: yield* Effect.promise(() =>
                      page.locator("#transaction-title").evaluate(typography)
                    ),
                    code: yield* Effect.promise(() =>
                      page.locator(".code-panel pre").first().evaluate(typography)
                    ),
                    panel: yield* Effect.promise(() =>
                      page.locator(".code-panel").first().evaluate(typography)
                    ),
                    header: yield* Effect.promise(() =>
                      page.locator(".file-label").first().evaluate(typography)
                    ),
                    accent: Str.trim(
                      yield* Effect.promise(() =>
                        page.evaluate(() =>
                          getComputedStyle(document.documentElement).getPropertyValue("--accent")
                        )
                      )
                    ),
                    tokens: yield* readTokens(page.locator(".code-panel pre span[style]"))
                  }

                  yield* shot("landing-full")
                  yield* shot("landing-hero", null, false)

                  const fullSha256 = SharedStyles.sha(
                    yield* Effect.promise(() => readFile(resolve(evidence, `${width}-landing-full.png`)))
                  )

                  const comparisonWidth = Option.filter(
                    Option.some(width),
                    (size): size is 1440 | 390 => size !== 320
                  )

                  yield* Option.match(Option.all({ owner: preservation, size: comparisonWidth }), {
                    onNone: () => Effect.void,
                    onSome: ({ owner, size }) =>
                      Effect.gen(function* () {
                        const screenshot = yield* Effect.promise(() =>
                          Preservation.compareOwnerLanding(owner, size, {
                            full: resolve(evidence, `${width}-landing-full.png`),
                            hero: resolve(evidence, `${width}-landing-hero.png`)
                          })
                        )

                        yield* Ref.update(ownerScreenshots, A.append(screenshot))
                      })
                  })

                  yield* Ref.update(results, (r) => ({
                    ...r,
                    landing: A.append(r.landing, { ...landing, fullSha256 })
                  }))

                  yield* Effect.promise(() => page.goto(origin + "/docs"))
                  yield* Effect.promise(() => expect(page.locator("h1")).toBeVisible())
                  yield* shot("docs-full")
                  yield* Effect.promise(() => page.keyboard.press("Tab"))

                  yield* Effect.promise(() =>
                    expect(page.getByRole("link", { name: "Skip to content" })).toBeFocused()
                  )

                  yield* Effect.promise(() => page.keyboard.press("Enter"))
                  yield* openMenu()

                  yield* Effect.promise(() =>
                    page.locator('.ej-nav-group a[href="/docs/reference/modules"]').click()
                  )

                  yield* Effect.promise(() =>
                    page.locator('.sl-markdown-content a[href="/docs/reference/modules/job"]').click()
                  )

                  yield* openMenu()
                  const defining = page.locator('.ej-nav-group a[href="/docs/reference/definitions"]')
                  yield* Effect.promise(() => expect(defining).toHaveText("Definitions and production"))

                  yield* Effect.promise(() =>
                    expect(defining).toHaveAttribute("href", "/docs/reference/definitions")
                  )

                  yield* Effect.promise(() => defining.click())
                  yield* Effect.promise(() => expect(page).toHaveURL(origin + "/docs/reference/definitions"))

                  yield* Effect.promise(() =>
                    expect(page.locator("h1")).toHaveText("Definitions and production")
                  )

                  yield* Effect.promise(() =>
                    expect(page.locator('.ej-nav-group a[aria-current="page"]')).toHaveCount(1)
                  )

                  yield* Effect.promise(() =>
                    expect(page.locator('.ej-nav-group a[aria-current="page"]')).toHaveText(
                      "Definitions and production"
                    )
                  )

                  assert.strictEqual(yield* Effect.promise(() => page.evaluate(() => location.hash)), "")
                  yield* shot("definitions-full")

                  yield* Effect.when(
                    Effect.gen(function* () {
                      const tables = page.locator(".sl-markdown-content table")

                      const index = yield* Effect.promise(() =>
                        tables.evaluateAll((nodes) =>
                          // oxlint-disable-next-line effecttsgo/prefer-effect-array -- Serialized Playwright callback measures live DOM nodes without imports.
                          nodes.findIndex((node) => node.scrollWidth > node.clientWidth)
                        )
                      )

                      assert(index >= 0, "Reference tables must scroll locally on mobile")
                      const table = tables.nth(index)
                      yield* Effect.promise(() => table.focus())
                      yield* Effect.promise(() => expect(table).toBeFocused())
                      yield* Effect.promise(() => page.keyboard.press("ArrowRight"))

                      yield* Effect.promise(() =>
                        expect.poll(() => table.evaluate((node) => node.scrollLeft)).toBeGreaterThan(0)
                      )

                      yield* Effect.promise(() =>
                        table.evaluate((node) => {
                          node.scrollTo({ left: node.scrollWidth, behavior: "instant" })
                        })
                      )

                      yield* shot("reference-local-scroll", table)
                    }),
                    Effect.succeed(width < 800)
                  )

                  yield* openMenu()
                  yield* Effect.promise(() => page.locator('.ej-nav-group a[href="/docs"]').click())
                  yield* Effect.promise(() => expect(page).toHaveURL(origin + "/docs"))
                  yield* Effect.promise(() => expect(page.locator("h1")).toHaveText("Getting Started"))

                  yield* Effect.promise(() =>
                    expect(page.locator('.ej-nav-group a[aria-current="page"]')).toHaveText("Getting Started")
                  )

                  const tutorialBody = yield* Effect.promise(() => page.locator("body").evaluate(typography))

                  const heading = yield* Effect.promise(() =>
                    page.locator(".sl-markdown-content h2").first().evaluate(typography)
                  )

                  const example = page.locator(".expressive-code").filter({ hasText: "placeOrder" }).first()
                  const code = yield* Effect.promise(() => example.locator("pre > code").evaluate(typography))
                  const panel = yield* Effect.promise(() => example.locator("pre").evaluate(typography))

                  const header = yield* Effect.promise(() =>
                    example.locator(".frame .header").evaluate(typography)
                  )

                  const headerPaint = yield* Effect.promise(() =>
                    example.locator(".frame .header").evaluate((node) => {
                      const title = node.querySelector(".title")
                      const frame = node.closest(".frame")

                      // oxlint-disable-next-line effect-jobs/no-if -- Narrow nullable DOM nodes inside the serialized Playwright callback.
                      if (!title || !frame) {
                        return null
                      }

                      return {
                        before: getComputedStyle(node, "::before").backgroundColor,
                        title: getComputedStyle(title).backgroundColor,
                        frame: getComputedStyle(frame).backgroundColor,
                        gradient: getComputedStyle(node).backgroundImage,
                        height: node.getBoundingClientRect().height
                      }
                    })
                  )

                  assert(headerPaint, "Missing example title or frame")
                  yield* shot("code-panel", example)
                  const tokens = yield* readTokens(page.locator(".expressive-code .ec-line span[style]"))

                  const common = A.flatMap(["const", "yield", "function", '"orders"'], (text) =>
                    Option.toArray(
                      Option.gen(function* () {
                        const left = yield* A.findFirst(landing.tokens, (token) => token.text === text)
                        const right = yield* A.findFirst(tokens, (token) => token.text === text)

                        return { text, landing: left.color, docs: right.color }
                      })
                    )
                  )

                  assert(common.length >= 2)
                  A.forEach(common, (token) => assert.strictEqual(token.docs, token.landing, token.text))
                  const tokenColors = A.dedupe(A.map(tokens, (token) => token.color))
                  assert(tokenColors.length >= 4)
                  const normalPalette = A.dedupe(A.map(landing.tokens, (token) => token.color))

                  A.forEach(normalPalette, (color) =>
                    assert(A.contains(tokenColors, color), `Native Github Dark token: ${color}`)
                  )

                  assert.strictEqual(tutorialBody.background, landing.body.background)
                  assert.strictEqual(tutorialBody.font, landing.body.font)
                  assert.strictEqual(tutorialBody.size, "16px")
                  assert.strictEqual(heading.font, landing.heading.font)
                  assert(parseFloat(heading.size) >= 24 && parseFloat(heading.size) < 35)
                  assert.strictEqual(code.font, landing.code.font)
                  assert.strictEqual(code.size, "14px")
                  assert.strictEqual(code.lineHeight, landing.code.lineHeight)
                  assert.strictEqual(panel.background, landing.panel.background)
                  assert.strictEqual(panel.border, landing.panel.border)
                  assert.strictEqual(panel.radius, landing.panel.radius)
                  assert.strictEqual(header.background, landing.header.background)
                  assert.strictEqual(header.font, landing.header.font)
                  assert.strictEqual(header.size, landing.header.size)
                  assert.strictEqual(header.lineHeight, landing.header.lineHeight)
                  assert.strictEqual(headerPaint.title, landing.panel.background)
                  assert(Str.includes(headerPaint.gradient, landing.panel.background))
                  assert(Math.abs(headerPaint.height - 44) < 0.5)

                  const padding = yield* Effect.promise(() =>
                    page
                      .locator(".expressive-code")
                      .first()
                      .evaluate((node) => ({
                        inline: getComputedStyle(node).getPropertyValue("--ec-codePadInl"),
                        block: getComputedStyle(node).getPropertyValue("--ec-codePadBlk")
                      }))
                  )

                  const comparison = {
                    width,
                    body: tutorialBody,
                    heading,
                    code,
                    panel,
                    header,
                    headerPaint,
                    commonTokens: common,
                    tokenColors,
                    responsivePadding: { inline: Str.trim(padding.inline), block: Str.trim(padding.block) }
                  }

                  const copy = example.locator(".copy button")
                  yield* Effect.promise(() => expect(copy).toBeVisible())
                  yield* Effect.promise(() => context.grantPermissions(["clipboard-read", "clipboard-write"]))
                  yield* Effect.promise(() => copy.click())

                  assert(
                    Str.includes(
                      yield* Effect.promise(() => page.evaluate(() => navigator.clipboard.readText())),
                      "placeOrder"
                    )
                  )

                  const longCode = yield* Effect.promise(() =>
                    page.locator(".expressive-code pre").evaluateAll((nodes) =>
                      // oxlint-disable-next-line effecttsgo/prefer-effect-array -- Serialized Playwright callback measures live DOM nodes without imports.
                      nodes.findIndex((node) => node.scrollWidth > node.clientWidth + 10)
                    )
                  )

                  assert(width >= 800 || longCode >= 0, "Long source has an intentional local scroller")

                  yield* Ref.update(results, (r) => ({
                    ...r,
                    styleComparison: A.append(r.styleComparison, {
                      ...comparison,
                      localCodeScrollTested: longCode >= 0
                    })
                  }))

                  yield* Effect.when(
                    Effect.gen(function* () {
                      const scrollable = page.locator(".expressive-code pre").nth(longCode)
                      yield* Effect.promise(() => scrollable.focus())
                      yield* Effect.promise(() => expect(scrollable).toBeFocused())
                      yield* Effect.promise(() => page.keyboard.press("ArrowRight"))

                      yield* Effect.promise(() =>
                        expect.poll(() => scrollable.evaluate((node) => node.scrollLeft)).toBeGreaterThan(0)
                      )
                    }),
                    Effect.succeed(longCode >= 0)
                  )

                  yield* Effect.forEach(
                    [
                      "/docs",
                      "/docs/start/tutorial",
                      "/docs/start/why-background-jobs",
                      "/docs/reference/definitions",
                      "/docs/reference/postgresql",
                      "/docs/execution/workers",
                      "/docs/persistence/postgresql",
                      "/docs/persistence/drizzle"
                    ],
                    Effect.fnUntraced(function* (path: string) {
                      yield* Effect.promise(() => page.goto(origin + path))

                      yield* Effect.when(
                        Effect.gen(function* () {
                          yield* Effect.promise(() =>
                            page.waitForURL(origin + "/docs", { waitUntil: "domcontentloaded" })
                          )
                        }),
                        Effect.succeed(path === "/docs/start/tutorial")
                      )

                      yield* Effect.promise(() => expect(page.locator("h1")).toBeVisible())

                      assert.strictEqual(
                        (yield* Effect.promise(() => page.locator("body").evaluate(typography))).background,
                        "rgb(23, 23, 25)"
                      )

                      const bodyText = yield* Effect.promise(() =>
                        page.locator("body").evaluate((node) => node.textContent)
                      )

                      assert.strictEqual(
                        Str.includes(bodyText, "Durable by design") ||
                          Str.includes(bodyText, "Effect-native. PostgreSQL-backed."),
                        false
                      )

                      yield* Effect.promise(() =>
                        expect(page.locator(".ej-nav-intro, .ej-nav-footer")).toHaveCount(0)
                      )

                      yield* overflow()

                      yield* checkFonts(page.locator(".expressive-code pre > code"))

                      assert.strictEqual(
                        yield* Effect.promise(() =>
                          page.locator(".ej-header").evaluate((node) => getComputedStyle(node).display)
                        ),
                        "flex"
                      )

                      assert.strictEqual(
                        yield* Effect.promise(() =>
                          page
                            .locator(".ej-wordmark")
                            .evaluate((node) => getComputedStyle(node).textDecorationLine)
                        ),
                        "none"
                      )

                      yield* Effect.when(
                        Effect.gen(function* () {
                          const check = yield* Effect.promise(() =>
                            SharedStyles.inspect(
                              page,
                              output,
                              resolve(docsEvidence, `${width}-docs-shared-disabled.png`)
                            )
                          )

                          yield* Effect.promise(() =>
                            page.screenshot({
                              path: resolve(docsEvidence, `${width}-docs.png`),
                              fullPage: true
                            })
                          )

                          yield* Effect.promise(() =>
                            expect(page.locator("button[data-open-modal]")).toBeEnabled()
                          )

                          yield* Effect.promise(() => page.keyboard.press("Control+k"))

                          yield* Effect.promise(() =>
                            expect(page.locator("site-search dialog")).toBeVisible()
                          )

                          yield* Effect.promise(() =>
                            page.locator(".pagefind-ui__search-input").fill("transaction")
                          )

                          yield* Effect.promise(() =>
                            expect(page.locator(".pagefind-ui__result-link").first()).toBeVisible({
                              timeout: 15000
                            })
                          )

                          yield* Effect.promise(() => page.keyboard.press("Escape"))
                          yield* Effect.promise(() => expect(page.locator("site-search dialog")).toBeHidden())

                          yield* Ref.update(
                            checks,
                            A.append({ ...check, width, path, routes: [], searchUnderEmittedCsp: true })
                          )
                        }),
                        Effect.succeed(path === "/docs")
                      )

                      yield* Effect.when(
                        Effect.gen(function* () {
                          const illustration = page.locator("job-visual").first()
                          yield* Effect.promise(() => illustration.scrollIntoViewIfNeeded())

                          yield* Effect.promise(() =>
                            expect(illustration).not.toHaveAttribute("data-step", "final")
                          )

                          yield* Effect.promise(() =>
                            expect(illustration.locator("svg").first()).toHaveCSS("display", "block")
                          )

                          yield* Effect.promise(() =>
                            page.screenshot({
                              path: resolve(docsEvidence, `${width}-${basename(path)}.png`),
                              fullPage: true
                            })
                          )
                        }),
                        Effect.succeed(Str.includes(path, "/start/"))
                      )

                      yield* Effect.when(
                        Effect.gen(function* () {
                          const visual = page.locator("job-visual").first()
                          yield* Effect.promise(() => visual.scrollIntoViewIfNeeded())

                          yield* Effect.promise(() =>
                            expect(visual).not.toHaveAttribute("data-step", "final")
                          )

                          yield* checkFonts(visual.locator("code"))
                          yield* shot("tutorial-illustration", visual)

                          yield* Effect.forEach(
                            yield* Effect.promise(() => page.locator("job-visual").all()),
                            Effect.fnUntraced(function* (diagram: Locator) {
                              yield* Effect.promise(() => diagram.scrollIntoViewIfNeeded())

                              yield* Effect.promise(() =>
                                expect(diagram).not.toHaveAttribute("data-step", "final")
                              )

                              yield* Effect.promise(() => diagram.locator('[data-action="reset"]').click())

                              const step = diagram.locator('[data-action="step"]')

                              yield* Effect.repeat(
                                Effect.gen(function* () {
                                  const overflowNodes = yield* Effect.promise(() =>
                                    diagram.locator("div[data-node], .jv-row").evaluateAll((nodes) =>
                                      nodes
                                        // oxlint-disable-next-line effecttsgo/prefer-effect-array -- Serialized Playwright callback measures live DOM nodes without imports.
                                        .filter((node) => node.scrollWidth > node.clientWidth + 1)
                                        // oxlint-disable-next-line effecttsgo/prefer-effect-array -- Serialized Playwright callback measures live DOM nodes without imports.
                                        .map((node) => ({
                                          role: node.dataset["node"] ?? "row",
                                          client: node.clientWidth,
                                          scroll: node.scrollWidth,
                                          text: node.textContent
                                        }))
                                    )
                                  )

                                  assert.deepStrictEqual(
                                    overflowNodes,
                                    [],
                                    "Illustration values stay readable at every inspected stage"
                                  )

                                  yield* overflow()

                                  const disabled = yield* Effect.promise(() => step.isDisabled())

                                  yield* Effect.when(
                                    Effect.promise(() => step.click()),
                                    Effect.succeed(!disabled)
                                  )

                                  return disabled
                                }),
                                { until: (disabled) => disabled, times: 11 }
                              )

                              yield* Effect.promise(() =>
                                expect(diagram.locator('[data-action="step"]')).toBeDisabled()
                              )

                              const visual = yield* Effect.promise(() =>
                                diagram.getAttribute("data-job-visual")
                              )

                              assert(visual, "Missing tutorial diagram name")
                              yield* shot(`tutorial-${visual}-final`, diagram)
                            })
                          )
                        }),
                        Effect.succeed(path === "/docs/start/tutorial")
                      )

                      const route = {
                        width,
                        path,
                        title: yield* Effect.promise(() => page.locator("h1").innerText()),
                        expressiveCodeBlocks: yield* Effect.promise(() =>
                          page.locator(".expressive-code").count()
                        ),
                        codeOverflows: yield* Effect.promise(() =>
                          page.locator(".expressive-code pre").evaluateAll(
                            // oxlint-disable-next-line effecttsgo/prefer-effect-array -- Serialized Playwright callback measures live DOM nodes without imports.
                            (nodes) => nodes.filter((node) => node.scrollWidth > node.clientWidth).length
                          )
                        )
                      }

                      yield* Ref.update(results, (r) => ({ ...r, routes: A.append(r.routes, route) }))

                      yield* Ref.update(
                        checks,
                        A.map((check) =>
                          B.match(check.width === width, {
                            onTrue: () => ({ ...check, routes: A.append(check.routes, path) }),
                            onFalse: () => check
                          })
                        )
                      )

                      yield* collectViolations
                    })
                  )

                  yield* Effect.promise(() => page.goto(origin + "/docs/reference/definitions"))
                  const desktop = width === 1440

                  const toc = B.match(desktop, {
                    onTrue: () => ".right-sidebar starlight-toc",
                    onFalse: () => "mobile-starlight-toc"
                  })

                  const expandToc = Effect.when(
                    Effect.promise(() => page.locator("mobile-starlight-toc summary").click()),
                    Effect.succeed(!desktop)
                  )

                  yield* expandToc
                  yield* Effect.promise(() => page.locator(`${toc} a[href="#jobs"]`).click())

                  yield* Effect.promise(() =>
                    expect(page).toHaveURL(origin + "/docs/reference/definitions#jobs")
                  )

                  yield* shot("definitions-section", null, false)
                  yield* Effect.promise(() => page.goto(origin + "/docs/reference/definitions"))
                  yield* expandToc
                  const keyboardToc = page.locator(`${toc} a[href="#policy"]`)
                  yield* Effect.promise(() => keyboardToc.focus())
                  yield* Effect.promise(() => page.keyboard.press("Enter"))

                  yield* Effect.promise(() =>
                    expect(page).toHaveURL(origin + "/docs/reference/definitions#policy")
                  )

                  yield* shot("definitions-keyboard-section", null, false)
                })
            })

            yield* Effect.promise(() => context.close())
          })
        )

        yield* Effect.when(
          Effect.forEach(
            widths,
            Effect.fnUntraced(function* (width: (typeof widths)[number]) {
              const context = yield* Effect.promise(() =>
                browser.newContext({
                  javaScriptEnabled: false,
                  viewport: { width, height: 1000 },
                  colorScheme: "light"
                })
              )

              const page = yield* Effect.promise(() => context.newPage())

              yield* Effect.forEach(
                ["/docs", "/docs/reference/definitions", "/docs/start/tutorial"],
                Effect.fnUntraced(function* (path: string) {
                  yield* Effect.promise(() => page.goto(origin + path))
                  yield* Effect.promise(() => expect(page.locator("h1")).toBeVisible())

                  assert.strictEqual(
                    (yield* Effect.promise(() => page.locator("body").evaluate(typography))).background,
                    "rgb(23, 23, 25)"
                  )

                  assert(
                    yield* Effect.promise(() =>
                      page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)
                    )
                  )

                  yield* Effect.promise(() =>
                    expect(page.locator('.ej-nav-group a[href="/docs/reference/modules"]')).toHaveText(
                      "Public modules"
                    )
                  )

                  yield* Effect.when(
                    Effect.gen(function* () {
                      yield* Effect.promise(() =>
                        expect(page.locator('.ej-nav-group a[aria-current="page"]')).toHaveAttribute(
                          "href",
                          path
                        )
                      )
                    }),
                    Effect.succeed(path === "/docs/reference/definitions")
                  )
                })
              )

              yield* Effect.promise(() => context.close())
            })
          ),
          Effect.succeed(!before)
        )

        assert.deepStrictEqual(MutableList.toArray(errors), [])
        assert.deepStrictEqual((yield* Ref.get(results)).violations, [])
        assert(!Option.isSome(preservation) || (yield* Ref.get(ownerScreenshots)).length === 2)
      }),
    ({ browser, port, close }, exit) =>
      Effect.gen(function* () {
        const chromium = browser.version()
        yield* Effect.promise(() => close())

        const status = Exit.match(exit, {
          onFailure: () => "FAILED",
          onSuccess: () => B.match(before, { onTrue: () => "F1_REPRODUCED", onFalse: () => "PASS" })
        })

        const error = Exit.match(exit, {
          onSuccess: () => undefined,
          onFailure: (cause) => {
            const failure = Cause.squash(cause)

            return String((failure instanceof Error && failure.stack) || failure)
          }
        })

        const screenshots = yield* Ref.get(ownerScreenshots)

        const ownerPreservation = Option.match(preservation, {
          onSome: (owner) => ({
            status: B.match(Exit.isSuccess(exit), { onTrue: () => "PASS", onFalse: () => "FAILED" }),
            manifest: owner.manifest,
            sourceChecks: owner.sourceChecks,
            screenshots
          }),
          onNone: () => ({
            status: "NOT_REQUESTED",
            detail:
              "No approved-before source/image comparison was run; current landing is captured for computed-style comparison only."
          })
        })

        const report = {
          ...(yield* Ref.get(results)),
          ownerPreservation,
          port,
          chromium,
          errors: MutableList.toArray(errors),
          serverStopped: true,
          status,
          error
        }

        yield* Effect.when(writeReport(resolve(evidence, "results.json"), report), Effect.succeed(!before))
        const inspected = yield* Ref.get(checks)

        yield* writeReport(resolve(docsEvidence, "docs.json"), {
          mode: B.match(before, { onTrue: () => "REPRODUCE_F1", onFalse: () => "VERIFY_F1" }),
          output,
          indexSha256,
          port,
          checks: inspected,
          sharedAsset: inspected[0]?.sharedAsset,
          errors: report.errors,
          violations: report.violations,
          chromium,
          serverStopped: true,
          status: B.match(status === "PASS", { onTrue: () => "F1_CORRECTED", onFalse: () => status }),
          error
        })
      })
  )

  const ownerStatus = B.match(Option.isSome(preservation), {
    onTrue: () => "PASS",
    onFalse: () => "NOT_REQUESTED"
  })

  yield* Console.log(
    B.match(before, {
      onTrue: () => "F1_REPRODUCED: shared stylesheet positive control",
      onFalse: () =>
        `PASS: portable docs/current-landing styles, dedicated definitions/current nav, 1440/390/320 reading/search/TOC, noJS/reduced/CSP, F1 negative control; owner preservation ${ownerStatus}; server stopped.`
    })
  )
})

NodeRuntime.runMain(main)
