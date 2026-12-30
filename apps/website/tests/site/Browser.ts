import { mkdirSync, writeFileSync, readFileSync, readdirSync } from "node:fs"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { NodeRuntime } from "@effect/platform-node"
import { expect } from "@playwright/test"
import { assert } from "chai"
import * as A from "effect/Array"
import * as B from "effect/Boolean"
import * as Config from "effect/Config"
import * as Console from "effect/Console"
import * as Effect from "effect/Effect"
import * as MutableRef from "effect/MutableRef"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as S from "effect/String"
import { extractRegion } from "../../src/components/docs/ExtractExample.ts"
import { launch } from "../modernization/FixtureServer.ts"
import { serveGuide } from "../modernization/Guide.ts"

// Built static docs only. No backend, private data, or hosted qualification.
const repository = fileURLToPath(new URL("../../../../", import.meta.url))

const encode = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown, { space: 2 }))

const writeReport = Effect.fnUntraced(function* (path: string, data: unknown, newline = "\n") {
  const json = yield* encode(data)
  yield* Effect.try(() => writeFileSync(path, json + newline))
})

const docsPath = (route: string) =>
  B.match(route.length > 0, { onTrue: () => "/docs/" + route, onFalse: () => "/docs" })

const renderedSource = (lines: string[]) =>
  A.join(
    A.map(lines, (line) => S.replaceAll(S.replaceAll(line, "\u200b", ""), "\n", "")),
    "\n"
  )

const afterPaint = (reset: boolean) => {
  // oxlint-disable-next-line no-restricted-globals -- Playwright waits for two animation frames in Chromium without host imports.
  const { promise, resolve: done } = Promise.withResolvers<number>()

  // oxlint-disable-next-line effect-jobs/no-if -- Chromium must scroll before scheduling frames only for the initial capture.
  if (reset) {
    scrollTo(0, 0)
  }

  requestAnimationFrame(() => requestAnimationFrame(done))

  return promise
}

const main = Effect.gen(function* () {
  const evidence = resolve(
    repository,
    yield* Config.String("SITE_EVIDENCE_DIRECTORY").pipe(
      Config.withDefault("apps/website/dist/evidence/evidence")
    )
  )

  yield* Effect.try(() => mkdirSync(evidence, { recursive: true }))

  const server = yield* Effect.acquireRelease(
    Effect.tryPromise(() => serveGuide()),
    (s) => Effect.promise(() => s.close())
  )

  const failures = MutableRef.make<readonly string[]>([])

  const recordFailure = (message: string) => {
    MutableRef.update(failures, A.append(message))
  }

  yield* Effect.gen(function* () {
    const origin = server.origin

    const browser = yield* Effect.acquireRelease(
      Effect.tryPromise(() => launch()),
      (b) => Effect.promise(() => b.close())
    )

    const baseline = (yield* Config.String("SITE_TYPOGRAPHY_BASELINE").pipe(Config.withDefault(""))) === "1"

    // Parse the built artifact in Chromium: invalid paragraphs are repaired before
    // selectors run, so child structure (not `p p`) is the regression oracle.

    const parser = yield* Effect.tryPromise(() => browser.newPage())
    const built = resolve(repository, "apps/website/dist/site")

    const files = yield* Effect.try(() => readdirSync(built, { recursive: true, encoding: "utf8" }))

    const artifactAudit = yield* Effect.forEach(
      A.filter(files, S.endsWith(".html")),
      Effect.fnUntraced(function* (file: string) {
        const html = yield* Effect.try(() => readFileSync(resolve(built, file), "utf8"))

        const parsed = yield* Effect.tryPromise(() =>
          parser.evaluate((html) => {
            const doc = new DOMParser().parseFromString(html, "text/html")

            return {
              selected:
                doc.querySelector(".sl-markdown-content") &&
                Array.from(doc.querySelectorAll('.ej-nav-group a[aria-current="page"]'), (link) =>
                  link.getAttribute("href")
                ),

              parsedParagraphs: doc.querySelectorAll("p").length,
              // oxlint-disable-next-line effecttsgo/prefer-effect-array -- Count empty DOM paragraphs in Chromium without host imports.
              emptyParagraphs: Array.from(doc.querySelectorAll(".sl-markdown-content p")).filter((p) =>
                /^\s*$/.test(p.textContent)
              ).length,

              blockInParagraph: doc.querySelectorAll("p :is(p,div,ul,ol,pre,section)").length
            }
          }, html)
        )

        const audit = {
          selected: parsed.selected,
          sourceParagraphs: Array.from(S.matchAll(html, /<p(?:\s|>)/g)).length,
          parsedParagraphs: parsed.parsedParagraphs,
          emptyParagraphs: parsed.emptyParagraphs,
          blockInParagraph: parsed.blockInParagraph
        }

        yield* Effect.sync(() => {
          assert.deepEqual(
            audit.selected,
            ["/" + S.replace(file, /\/index\.html$/, "")],
            `${file}: sidebar selection`
          )
        }).pipe(Effect.when(Effect.succeed(S.startsWith(file, "docs/") && audit.selected !== null)))

        yield* Effect.sync(() => {
          assert.strictEqual(
            audit.parsedParagraphs,
            audit.sourceParagraphs,
            `${file}: parser must not create repaired paragraphs`
          )

          assert.strictEqual(audit.emptyParagraphs, 0, `${file}: no stray empty paragraphs`)
          assert.strictEqual(audit.blockInParagraph, 0, `${file}: valid prose content`)
        }).pipe(Effect.when(Effect.succeed(!baseline)))

        return { file, ...audit }
      })
    )

    yield* Effect.tryPromise(() => parser.close())
    yield* writeReport(`${evidence}/artifact-audit.json`, artifactAudit)

    const inspectTypography = () => {
      const box = (element: Element | null | undefined) => {
        // oxlint-disable-next-line effect-jobs/no-if -- Serialized geometry probe must handle missing DOM elements inside Chromium.
        if (!element) {
          return null
        }

        const { x, y, width, height, right, bottom } = element.getBoundingClientRect()

        return { x, y, width, height, right, bottom }
      }

      const article = document.querySelector(".sl-markdown-content")

      // oxlint-disable-next-line effect-jobs/no-if -- Serialized geometry probe must handle missing DOM elements inside Chromium.
      if (!article) {
        // oxlint-disable-next-line effect-jobs/no-throw -- Serialized geometry probe must handle missing DOM elements inside Chromium.
        throw new Error("Missing documentation article")
      }

      const paragraphs = Array.from(article.querySelectorAll(":scope > p"), (p) => {
        const style = getComputedStyle(p)
        const range = document.createRange()
        range.selectNodeContents(p)

        return {
          text: p.textContent,
          box: box(p),
          whiteSpace: style.whiteSpace,
          maxWidth: style.maxWidth,
          textWrap: style.textWrap,
          lines: new Set(Array.from(range.getClientRects(), (r) => Math.round(r.y))).size,
          breaks: p.querySelectorAll("br").length
        }
      })

      return {
        viewport: innerWidth,
        article: box(article),
        heading: box(document.querySelector("h1")),
        headings: Array.from(article.querySelectorAll(":scope > .sl-heading-wrapper"), box),
        code: box(article.querySelector(".expressive-code")),
        toc: box(document.querySelector(".right-sidebar-container")),
        overflow: document.documentElement.scrollWidth > innerWidth,
        paragraphs,
        rows: Array.from(article.querySelectorAll(".ej-outcome-list > div"), (row) => ({
          box: box(row),
          tags: Array.from(row.children, (c) => c.tagName),
          // oxlint-disable-next-line effecttsgo/prefer-effect-string -- Chromium serializes trimmed cell text without host imports.
          texts: Array.from(row.children, (c) => c.textContent.trim()),
          label: box(row.firstElementChild),
          description: box(row.children[1]),
          paragraphs: row.querySelectorAll("p").length,
          // oxlint-disable-next-line effecttsgo/prefer-effect-array -- Count empty DOM paragraphs in Chromium without host imports.
          empty: Array.from(row.querySelectorAll("p")).filter((p) => /^\s*$/.test(p.textContent)).length,

          nestedBlocks: row.querySelectorAll("p :is(p,div,ul,ol,pre,section)").length
        }))
      }
    }

    const assertTypography = (value: ReturnType<typeof inspectTypography>) => {
      assert(value.heading && value.article)
      assert.strictEqual(value.overflow, false, "page overflow")
      assert.ok(Math.abs(value.heading.x - value.article.x) < 1, "shared title start")
      const article = value.article

      A.forEach(value.headings, (heading) => {
        assert(heading)
        assert.ok(Math.abs(heading.x - article.x) < 1, "shared heading start")
      })

      Option.map(Option.fromNullishOr(value.code), (code) => {
        assert.ok(Math.abs(code.x - article.x) < 1, "shared code start")
      })

      A.forEach(value.paragraphs, (p) => {
        assert.strictEqual(p.whiteSpace, "normal", "normal prose whitespace")
        assert.strictEqual(p.textWrap, "wrap", "natural prose wrap")
        assert.strictEqual(p.maxWidth, "none", "no secondary prose measure")
        assert.strictEqual(p.breaks, 0, "no manual prose line breaks")
        assert(p.box)
        assert.ok(Math.abs(p.box.width - article.width) < 1, "prose fills article")
      })

      B.match(value.rows.length > 0, {
        onTrue: () => assert.strictEqual(value.rows.length, 3),
        onFalse: () => undefined
      })

      A.forEach(value.rows, (row) => {
        assert.deepEqual(row.tags, ["STRONG", "DIV"], "exact label and prose cell; no parser repairs")
        assert.ok(A.every(row.texts, Boolean), "no empty grid cells")
        assert.strictEqual(row.paragraphs, 1, "one description paragraph")
        assert.strictEqual(row.empty, 0)
        assert.strictEqual(row.nestedBlocks, 0)
        const stacked = value.viewport < 800 || article.width <= 608

        assert(row.description && row.label && row.box, "missing outcome cell geometry")

        const { description, label, box } = row

        B.match(stacked, {
          onTrue: () => {
            assert.ok(description.y >= label.bottom - 1, "stacked description")
            assert.ok(Math.abs(description.width - box.width) < 1, "full stacked width")
          },
          onFalse: () => {
            assert.ok(description.x >= label.right + 18, "description in second track")
            assert.ok(description.width > 300, "Unknown must not occupy label track")
            assert.ok(Math.abs(description.right - box.right) < 1)
          }
        })
      })

      B.match(value.viewport >= 1152, {
        onTrue: () => {
          assert(value.toc, "missing desktop TOC")
          assert.ok(value.toc.x >= article.right + 30, "TOC has its own track")
        },
        onFalse: () => undefined
      })
    }

    const reports = yield* Effect.forEach(
      ["concepts/api-design-decisions", "persistence/transactions", "", "start/why-background-jobs"],
      Effect.fnUntraced(function* (route: string) {
        const page = yield* Effect.tryPromise(() =>
          browser.newPage({
            viewport: { width: 1920, height: 1000 },
            reducedMotion: "reduce"
          })
        )

        page.on("pageerror", (error) => recordFailure(error.message))
        const response = yield* Effect.tryPromise(() => page.goto(origin + docsPath(route)))
        assert(response)

        assert.strictEqual(
          yield* Effect.tryPromise(() => response.text()),
          yield* Effect.try(() =>
            readFileSync(resolve(repository, "apps/website/dist/site/docs", route, "index.html"), "utf8")
          ),
          "HTTP serves exact built artifact"
        )

        yield* Effect.tryPromise(() => page.evaluate(() => document.fonts.ready))

        const typography = yield* Effect.forEach(
          [1920, 1440, 1024, 390, 1100, 1040, 980, 440, 360],
          Effect.fnUntraced(function* (width: number) {
            yield* Effect.tryPromise(() =>
              page.setViewportSize({
                width,
                height: B.match(width < 500, { onTrue: () => 844, onFalse: () => 1000 })
              })
            )

            const value = { ...(yield* Effect.tryPromise(() => page.evaluate(inspectTypography))), route }

            yield* Effect.sync(() => {
              assertTypography(value)
            }).pipe(Effect.when(Effect.succeed(!baseline)))

            yield* Effect.gen(function* () {
              const snippets = yield* Effect.forEach(
                [
                  ["Contracts.ts", "contract"],
                  ["First.ts", "request"]
                ] as const,
                ([file, region]) =>
                  Effect.try(() =>
                    extractRegion(
                      readFileSync(resolve(repository, "apps/website/examples/docs/orders", file), "utf8"),
                      region
                    )
                  )
              )

              const panels = page.locator(".expressive-code")
              yield* Effect.tryPromise(() => expect(panels).toHaveCount(snippets.length))
              yield* Effect.tryPromise(() => expect(page.locator("job-visual")).toHaveCount(0))

              yield* Effect.forEach(
                snippets,
                Effect.fnUntraced(function* (snippet: string, index: number) {
                  const lines = yield* Effect.tryPromise(() =>
                    panels.nth(index).locator(".ec-line .code").allTextContents()
                  )

                  assert.strictEqual(
                    renderedSource(lines),
                    snippet,
                    "API design snippet matches typechecked source"
                  )

                  assert.ok(
                    A.every(lines, (line) => !/\byield\s+\*|\byield\*[\t ]*$/.test(line)),
                    "Rendered yield* stays joined to its expression"
                  )
                })
              )

              yield* Effect.tryPromise(() =>
                panels.nth(1).screenshot({
                  path: `${evidence}/api-design-yield-${width}.png`
                })
              ).pipe(Effect.when(Effect.succeed([1440, 390].includes(width))))
            }).pipe(Effect.when(Effect.succeed(route === "concepts/api-design-decisions")))

            const codeStyle = yield* Effect.gen(function* () {
              const sourceByRoute: Record<string, readonly [string, string]> = {
                "persistence/transactions": ["PlaceOrder.ts", "request"],
                "": ["Inline.ts", "request"]
              }

              const source = sourceByRoute[route]
              assert(source, `Missing example for ${route}`)
              const [sourcePath, region] = source

              const panel = page
                .locator(".expressive-code")
                .filter({
                  has: page.locator(".title").getByText(sourcePath, { exact: true })
                })
                .first()

              const expected = yield* Effect.try(() =>
                extractRegion(
                  readFileSync(resolve(repository, "apps/website/examples/docs/orders", sourcePath), "utf8"),
                  region
                )
              )

              yield* Effect.tryPromise(() => expect(panel.locator(".title")).toHaveText(sourcePath))
              yield* Effect.tryPromise(() => expect(page.locator(".ej-code-role").first()).toBeVisible())

              const rendered = yield* Effect.tryPromise(() =>
                panel.locator(".ec-line .code").allTextContents()
              )

              assert.strictEqual(
                renderedSource(rendered),
                expected,
                "snippet indentation and logical blank lines"
              )

              yield* Effect.tryPromise(() =>
                page.context().grantPermissions(["clipboard-read", "clipboard-write"])
              )

              yield* Effect.tryPromise(() => panel.getByRole("button", { name: "Copy to clipboard" }).click())

              assert.strictEqual(
                yield* Effect.tryPromise(() => page.evaluate(() => navigator.clipboard.readText())),
                expected,
                "actual source copy"
              )

              return yield* Effect.tryPromise(() =>
                panel
                  .locator(".code")
                  .first()
                  .evaluate((code) => {
                    const style = getComputedStyle(code)

                    return {
                      whiteSpace: style.whiteSpace,
                      fontSize: style.fontSize,
                      lineHeight: style.lineHeight,
                      padding: style.padding
                    }
                  })
              )
            }).pipe(
              Effect.when(
                Effect.succeed(
                  route !== "concepts/api-design-decisions" && route !== "start/why-background-jobs"
                )
              )
            )

            const labels = yield* Effect.tryPromise(() =>
              page.locator(".expressive-code .header .title").evaluateAll((elements) =>
                Array.from(elements, (e) => ({
                  visible: e.getBoundingClientRect().width > 0,

                  text: e.textContent,
                  scrollHeight: e.scrollHeight,
                  clientHeight: e.clientHeight,
                  scrollWidth: e.scrollWidth,
                  clientWidth: e.clientWidth
                }))
              )
            )

            A.forEach(
              A.filter(labels, (l) => l.visible),
              (label) => {
                assert.ok(
                  label.scrollHeight <= label.clientHeight + 1,
                  `fully readable file label: ${label.text}`
                )

                assert.ok(label.scrollWidth <= label.clientWidth + 1, `wrapped file label: ${label.text}`)
              }
            )

            yield* Effect.tryPromise(() => page.evaluate(afterPaint, true))

            yield* Effect.gen(function* () {
              yield* Effect.tryPromise(() =>
                page.screenshot({
                  path: `${evidence}/${S.replaceAll(route, "/", "-")}-${width}-prose.png`
                })
              )

              yield* Effect.gen(function* () {
                yield* Effect.tryPromise(() =>
                  page
                    .locator(".expressive-code")
                    .first()
                    .evaluate((panel) => {
                      panel.scrollIntoView({ block: "start" })
                      scrollBy(0, -145)
                    })
                )

                yield* Effect.tryPromise(() =>
                  page.screenshot({
                    path: `${evidence}/${S.replaceAll(route, "/", "-")}-${width}-code.png`
                  })
                )
              }).pipe(
                Effect.when(
                  Effect.map(
                    Effect.tryPromise(() => page.locator(".expressive-code").count()),
                    (n) => n > 0
                  )
                )
              )

              const middle = page.locator(".sl-markdown-content > .sl-heading-wrapper").nth(1)

              yield* Effect.gen(function* () {
                yield* Effect.tryPromise(() =>
                  middle.evaluate((heading) => {
                    heading.scrollIntoView({ block: "start" })
                    scrollBy(0, -145)
                  })
                )

                yield* Effect.tryPromise(() =>
                  page.screenshot({
                    path: `${evidence}/${S.replaceAll(route, "/", "-")}-${width}-middle.png`
                  })
                )
              }).pipe(
                Effect.when(
                  Effect.map(
                    Effect.tryPromise(() => middle.count()),
                    (n) => n > 0
                  )
                )
              )

              yield* Effect.tryPromise(() =>
                page
                  .locator('[data-job-visual="handoff"]')
                  .screenshot({ path: `${evidence}/order-flow-${width}.png` })
              ).pipe(Effect.when(Effect.succeed(route === "")))

              yield* Effect.gen(function* () {
                yield* Effect.tryPromise(() =>
                  page
                    .locator(".ej-outcome-list > div")
                    .last()
                    .evaluate((row) => row.scrollIntoView({ block: "center" }))
                )

                yield* Effect.tryPromise(() => page.evaluate(afterPaint, false))

                yield* Effect.tryPromise(() => page.screenshot({ path: `${evidence}/unknown-${width}.png` }))
                yield* Effect.tryPromise(() => page.evaluate(() => scrollTo(0, 0)))
              }).pipe(Effect.when(Effect.succeed(value.rows.length > 0)))
            }).pipe(Effect.when(Effect.succeed([1920, 1440, 1024, 390].includes(width))))

            return Option.match(codeStyle, {
              onNone: () => value,
              onSome: (style) => ({ ...value, codeStyle: style })
            })
          })
        )

        yield* Effect.sync(() => {
          const variations = A.filter(
            typography,
            (v) => v.route === route && [1100, 1040, 980].includes(v.viewport)
          )

          const widths = A.map(variations, (v) => {
            const box = v.paragraphs[0]?.box
            assert(box, `Missing first paragraph on ${route} at ${v.viewport}px`)

            return Math.round(box.width)
          })

          assert.strictEqual(new Set(widths).size, 3, "prose width follows available track")

          assert.ok(
            new Set(
              A.map(variations, (v) =>
                A.join(
                  A.map(v.paragraphs, (p) => String(p.lines)),
                  ","
                )
              )
            ).size > 1,
            "natural line reflow at nearby widths"
          )
        }).pipe(Effect.when(Effect.succeed(!baseline)))

        yield* Effect.gen(function* () {
          yield* Effect.tryPromise(() => page.setViewportSize({ width: 1920, height: 1000 }))
          const original = yield* Effect.tryPromise(() => page.locator(".ej-outcome-list").innerHTML())

          yield* Effect.tryPromise(() =>
            page
              .locator(".ej-outcome-list > div")
              .last()
              .evaluate((row) => {
                // oxlint-disable-next-line effect-jobs/no-mutation -- Exercise Chromium HTML parser repair and restore the original markup.
                row.innerHTML =
                  "<strong>Commit outcome Unknown</strong><p><p>A lost response does not prove rollback.</p></p>"
              })
          )

          const repaired = yield* Effect.tryPromise(() => page.evaluate(inspectTypography))

          assert.throws(
            () => assertTypography(repaired),
            /exact label and prose cell/,
            "old nested markup negative control"
          )

          yield* Effect.tryPromise(() =>
            page.locator(".ej-outcome-list").evaluate((list, html) => {
              // oxlint-disable-next-line effect-jobs/no-mutation -- Exercise Chromium HTML parser repair and restore the original markup.
              list.innerHTML = html
            }, original)
          )

          const narrow = yield* Effect.tryPromise(() =>
            page.addStyleTag({
              content: ".sl-markdown-content > p { width: min(100%, 38rem) !important; }"
            })
          )

          const badWidth = yield* Effect.tryPromise(() => page.evaluate(inspectTypography))

          assert.throws(
            () => assertTypography(badWidth),
            /prose fills article/,
            "old narrow prose negative control"
          )

          yield* Effect.tryPromise(() =>
            narrow.evaluate((element) => element.parentNode?.removeChild(element))
          )
        }).pipe(Effect.when(Effect.succeed(route === "persistence/transactions" && !baseline)))

        yield* Effect.tryPromise(() => page.close())

        return typography
      })
    )

    yield* Effect.forEach(
      [
        "concepts/api-design-decisions",
        "persistence/transactions",
        "",
        "operations/production-checklist",
        "start/why-background-jobs"
      ],
      Effect.fnUntraced(function* (route: string) {
        const noJs = yield* Effect.tryPromise(() =>
          browser.newPage({
            javaScriptEnabled: false,
            viewport: { width: 390, height: 844 }
          })
        )

        yield* Effect.tryPromise(() => noJs.goto(origin + docsPath(route)))
        yield* Effect.tryPromise(() => expect(noJs.getByRole("heading", { level: 1 })).toBeVisible())

        yield* Effect.gen(function* () {
          assertTypography(yield* Effect.tryPromise(() => noJs.evaluate(inspectTypography)))
        }).pipe(Effect.when(Effect.succeed(!baseline)))

        yield* Effect.tryPromise(() => noJs.close())
      })
    )

    yield* writeReport(`${evidence}/typography.json`, {
      baseline,
      typography: A.flatten(reports),
      negativeControls: B.match(baseline, {
        onTrue: () => "not run",
        onFalse: () => "parser-repaired nested paragraph and 38rem prose both rejected"
      })
    })

    yield* Effect.forEach(
      [
        { width: 1440, height: 1000 },
        { width: 390, height: 844 }
      ],
      Effect.fnUntraced(function* (viewport: { width: number; height: number }) {
        const page = yield* Effect.tryPromise(() => browser.newPage({ viewport, reducedMotion: "reduce" }))
        page.on("pageerror", (error) => recordFailure(error.message))

        page.on("console", (message) => {
          B.match(message.type() === "error", {
            onTrue: () => recordFailure(message.text()),
            onFalse: () => undefined
          })
        })

        yield* Effect.tryPromise(() => page.goto(origin + "/docs"))

        yield* Effect.tryPromise(() =>
          expect(page.getByRole("heading", { level: 1 })).toHaveText("Getting Started")
        )

        assert.strictEqual(
          yield* Effect.tryPromise(() => page.evaluate(() => document.documentElement.dataset["theme"])),
          "dark"
        )

        assert.strictEqual(
          yield* Effect.tryPromise(() =>
            page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)
          ),
          true
        )

        yield* Effect.tryPromise(() => page.keyboard.press("Tab"))

        yield* Effect.tryPromise(() =>
          expect(page.getByRole("link", { name: "Skip to content" })).toBeFocused()
        )

        yield* Effect.tryPromise(() => page.getByRole("button", { name: "Search", exact: true }).click())
        yield* Effect.tryPromise(() => page.locator("#starlight__search input").fill("durable"))

        yield* Effect.tryPromise(() =>
          expect(page.locator(".pagefind-ui__result-link").first()).toBeVisible()
        )

        yield* Effect.tryPromise(() => page.keyboard.press("Escape"))
        yield* Effect.tryPromise(() => expect(page.getByRole("dialog")).not.toBeVisible())

        yield* Effect.tryPromise(() =>
          expect(page.getByRole("button", { name: "Search", exact: true })).toBeFocused()
        )

        const colors = yield* Effect.tryPromise(() =>
          page.evaluate(() => {
            const style = getComputedStyle(document.body)

            return { foreground: style.color, background: style.backgroundColor }
          })
        )

        const luminance = (color: string) => {
          const [red, green, blue] = A.map(A.take(Array.from(S.matchAll(color, /[0-9.]+/g)), 3), (match) => {
            const value = Number(match[0])

            const channel = value / 255

            return B.match(channel <= 0.04045, {
              onTrue: () => channel / 12.92,
              onFalse: () => ((channel + 0.055) / 1.055) ** 2.4
            })
          })

          assert(
            red !== undefined && green !== undefined && blue !== undefined,
            `Missing RGB channels in ${color}`
          )

          return red * 0.2126 + green * 0.7152 + blue * 0.0722
        }

        const foreground = luminance(colors.foreground)
        const background = luminance(colors.background)
        const contrast = (Math.max(foreground, background) + 0.05) / (Math.min(foreground, background) + 0.05)

        assert.ok(contrast >= 4.5, "body text contrast")

        yield* Effect.tryPromise(() =>
          page.evaluate(() => {
            document.documentElement.style.setProperty("zoom", "2")
          })
        )

        assert.strictEqual(
          yield* Effect.tryPromise(() =>
            page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)
          ),
          true,
          "200% zoom overflow"
        )

        yield* Effect.tryPromise(() =>
          page.evaluate(() => {
            document.documentElement.style.removeProperty("zoom")
          })
        )

        yield* Effect.tryPromise(() =>
          page.screenshot({
            path: `${evidence}/docs-${viewport.width}.png`,
            fullPage: true
          })
        )

        yield* Effect.tryPromise(() =>
          page
            .locator(".sl-markdown-content")
            .getByRole("link", { name: "production checklist", exact: true })
            .click()
        )

        yield* Effect.tryPromise(() =>
          expect(page.getByRole("heading", { level: 1 })).toHaveText("Production checklist")
        )

        yield* Effect.tryPromise(() =>
          expect(page.locator('.ej-nav-group a[aria-current="page"]')).toHaveText("Production checklist")
        )

        yield* Effect.tryPromise(() =>
          expect(page.locator(".sl-markdown-content input[type=checkbox]")).toHaveCount(21)
        )

        yield* Effect.tryPromise(() => expect(page.locator(".sl-markdown-content pre")).toHaveCount(5))

        assert.strictEqual(
          yield* Effect.tryPromise(() =>
            page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)
          ),
          true,
          "production checklist has no document overflow"
        )

        yield* Effect.tryPromise(() =>
          page.screenshot({
            path: `${evidence}/production-checklist-${viewport.width}.png`,
            fullPage: true
          })
        )

        yield* Effect.tryPromise(() => page.close())
      })
    )

    yield* Effect.forEach(
      [1440, 390],
      Effect.fnUntraced(function* (width: number) {
        const navigation = yield* Effect.tryPromise(() =>
          browser.newPage({ viewport: { width, height: 850 } })
        )

        navigation.on("pageerror", (error) => recordFailure(error.message))
        yield* Effect.tryPromise(() => navigation.goto(`${origin}/docs/reference`))
        yield* Effect.tryPromise(() => expect(navigation).toHaveURL(`${origin}/docs/reference/modules`))
        const reference = navigation.getByRole("region", { name: "API Reference" })

        const openMobileMenu = Effect.tryPromise(() => navigation.locator(".sl-menu-button").click()).pipe(
          Effect.when(Effect.succeed(width < 768))
        )

        yield* openMobileMenu

        yield* Effect.tryPromise(() =>
          expect(reference.getByRole("link", { name: "Public modules" })).toHaveAttribute(
            "aria-current",
            "page"
          )
        )

        yield* Effect.tryPromise(() =>
          expect(reference.getByRole("link", { name: "Overview", exact: true })).toHaveCount(0)
        )

        yield* Effect.tryPromise(() => navigation.goto(`${origin}/docs/reference/modules/postgres`))
        yield* openMobileMenu
        const active = reference.locator('a[aria-current="page"]')
        yield* Effect.tryPromise(() => expect(active).toHaveText("postgres"))
        yield* Effect.tryPromise(() => expect(active).toBeVisible())

        yield* Effect.tryPromise(() =>
          expect(reference.getByRole("link", { name: "sqlite", exact: true })).toBeVisible()
        )

        yield* Effect.tryPromise(() =>
          expect(reference.getByRole("link", { name: "Jobs", exact: true })).toHaveCount(0)
        )

        yield* Effect.gen(function* () {
          const sidebar = navigation.locator("#starlight__sidebar")

          yield* Effect.tryPromise(() =>
            sidebar.evaluate((pane) => {
              pane.scrollTo({ top: 350, behavior: "instant" })
            })
          )

          assert.strictEqual(yield* Effect.tryPromise(() => sidebar.evaluate((pane) => pane.scrollTop)), 350)
          yield* Effect.tryPromise(() => navigation.goto(`${origin}/docs/reference/modules/sqlite`))

          yield* Effect.tryPromise(() =>
            expect.poll(() => sidebar.evaluate((pane) => pane.scrollTop)).toBe(350)
          )

          yield* Effect.tryPromise(() => navigation.evaluate(() => window.scrollTo(0, 300)))
          yield* Effect.tryPromise(() => navigation.goto(`${origin}/docs/reference`))
          yield* Effect.tryPromise(() => expect(navigation).toHaveURL(`${origin}/docs/reference/modules`))

          yield* Effect.tryPromise(() =>
            expect.poll(() => sidebar.evaluate((pane) => pane.scrollTop)).toBe(350)
          )

          assert.strictEqual(yield* Effect.tryPromise(() => navigation.evaluate(() => window.scrollY)), 0)
        }).pipe(Effect.when(Effect.succeed(width >= 800)))

        yield* Effect.tryPromise(() => navigation.close())

        const page = yield* Effect.tryPromise(() =>
          browser.newPage({
            viewport: { width, height: 850 },
            reducedMotion: "reduce"
          })
        )

        page.on("pageerror", (error) => recordFailure(error.message))

        const openLab = Effect.fnUntraced(function* (slug: string, section: string = "deep-dives") {
          const response = yield* Effect.tryPromise(() => page.goto(`${origin}/docs/${section}/${slug}`))
          assert.strictEqual(response?.status(), 200)
          const lab = page.locator("figure.wd")
          yield* Effect.tryPromise(() => lab.scrollIntoViewIfNeeded())

          yield* Effect.tryPromise(() =>
            expect(lab.locator("xpath=ancestor::astro-island")).not.toHaveAttribute("ssr", "")
          )

          assert.strictEqual(
            yield* Effect.tryPromise(() => page.evaluate(() => document.documentElement.scrollWidth)),
            width
          )

          return lab
        })

        const worker = yield* openLab("worker-limits")

        yield* Effect.tryPromise(() =>
          worker.getByRole("slider", { name: "Workers", exact: true }).press("End")
        )

        yield* Effect.tryPromise(() => expect(worker.getByRole("region", { name: "Worker 3" })).toBeVisible())

        yield* Effect.tryPromise(() =>
          expect(worker.getByRole("group", { name: "Simulated drain statistics" })).toContainText(
            "peak running"
          )
        )

        const budgets = yield* openLab("budgets")
        const elapsed = budgets.getByRole("slider", { name: "Scheduling delay" })

        yield* Effect.replicateEffect(
          Effect.tryPromise(() => elapsed.press("ArrowRight")),
          3,
          { discard: true }
        )

        yield* Effect.tryPromise(() => expect(budgets.getByRole("status")).toContainText("Missing 100 ms"))

        const retry = yield* openLab("durable-retries")

        yield* Effect.replicateEffect(
          Effect.tryPromise(() => retry.getByRole("button", { name: "Step" }).click()),
          4,
          { discard: true }
        )

        yield* Effect.tryPromise(() =>
          expect(retry.getByRole("region", { name: "PostgreSQL" })).toContainText("Retrying")
        )

        yield* Effect.tryPromise(() =>
          expect(retry.getByRole("region", { name: "Worker" })).toContainText("Too early to claim")
        )

        const outcomes = yield* openLab("job-states")
        yield* Effect.tryPromise(() => outcomes.getByRole("button", { name: "Lost response" }).click())

        yield* Effect.replicateEffect(
          Effect.tryPromise(() => outcomes.getByRole("button", { name: "Step" }).click()),
          3,
          { discard: true }
        )

        yield* Effect.tryPromise(() =>
          expect(outcomes.getByRole("region", { name: "PostgreSQL" })).toContainText("Running")
        )

        yield* Effect.tryPromise(() =>
          expect(outcomes.getByRole("region", { name: "Worker" })).toContainText("Response lost")
        )

        const rollout = yield* openLab("migrations")
        yield* Effect.tryPromise(() => rollout.getByRole("button", { name: "Producer first" }).click())

        yield* Effect.replicateEffect(
          Effect.tryPromise(() => rollout.getByRole("button", { name: "Step" }).click()),
          2,
          { discard: true }
        )

        yield* Effect.tryPromise(() =>
          expect(rollout.getByRole("region", { name: "Worker fleet" })).toContainText("v1 only")
        )

        yield* Effect.tryPromise(() =>
          expect(rollout.locator("figcaption")).toContainText("v2 remains pending")
        )

        const encryption = yield* openLab("encryption")
        yield* Effect.tryPromise(() => encryption.getByRole("button", { name: "Remove K1 too soon" }).click())

        yield* Effect.replicateEffect(
          Effect.tryPromise(() => encryption.getByRole("button", { name: "Step" }).click()),
          3,
          { discard: true }
        )

        yield* Effect.tryPromise(() =>
          expect(encryption.getByRole("region", { name: "Worker" })).toContainText("Open failed")
        )

        const flow = yield* openLab("flows", "execution")
        const next = flow.getByRole("button", { name: "Step" })

        yield* Effect.tryPromise(() => next.click())

        yield* Effect.tryPromise(() =>
          expect(flow.getByRole("region", { name: "Parent" })).toContainText("WaitingForChildren")
        )

        yield* Effect.tryPromise(() => next.click())
        yield* Effect.tryPromise(() => next.click())

        yield* Effect.tryPromise(() =>
          expect(flow.getByRole("region", { name: "Parent" })).toContainText("[5, 7]")
        )

        yield* Effect.tryPromise(() =>
          expect(flow.getByRole("region", { name: "Caller" })).not.toContainText("12")
        )

        yield* Effect.tryPromise(() => next.click())
        yield* Effect.tryPromise(() => next.click())

        yield* Effect.tryPromise(() =>
          expect(flow.getByRole("region", { name: "Caller" })).toContainText("12")
        )

        yield* Effect.tryPromise(() => flow.screenshot({ path: `${evidence}/stock-flow-${width}.png` }))
        yield* Effect.tryPromise(() => flow.getByRole("button", { name: "East fails" }).click())

        yield* Effect.replicateEffect(
          Effect.tryPromise(() => next.click()),
          3,
          { discard: true }
        )

        yield* Effect.tryPromise(() =>
          expect(flow.getByRole("region", { name: "Parent" })).toContainText("Children")
        )

        yield* Effect.tryPromise(() =>
          expect(flow.getByRole("region", { name: "Caller" })).not.toContainText("12")
        )

        const repeat = yield* openLab("repeatable-jobs", "execution")
        yield* Effect.tryPromise(() => repeat.getByRole("button", { name: "Step" }).click())
        yield* Effect.tryPromise(() => repeat.getByRole("button", { name: "Step" }).click())

        yield* Effect.tryPromise(() =>
          expect(repeat.getByRole("region", { name: "Latest job" })).toContainText("09:45")
        )

        yield* Effect.tryPromise(() =>
          expect(repeat.getByRole("region", { name: "stock.west" })).toContainText("10:00")
        )

        yield* Effect.tryPromise(() => repeat.getByRole("button", { name: "Two schedulers" }).click())

        yield* Effect.replicateEffect(
          Effect.tryPromise(() => repeat.getByRole("button", { name: "Step" }).click()),
          3,
          { discard: true }
        )

        yield* Effect.tryPromise(() =>
          expect(repeat.getByRole("region", { name: "Scheduler" })).toContainText("Skipped")
        )

        const recovery = yield* openLab("recovery", "execution")

        yield* Effect.replicateEffect(
          Effect.tryPromise(() => recovery.getByRole("button", { name: "Step" }).click()),
          5,
          { discard: true }
        )

        yield* Effect.tryPromise(() =>
          expect(recovery.getByRole("region", { name: "Job J07" })).toContainText("Succeeded")
        )

        yield* Effect.tryPromise(() =>
          expect(recovery.getByRole("region", { name: "Mail provider" }).locator("dd").last()).toHaveText("1")
        )

        yield* Effect.tryPromise(() => page.goto(`${origin}/docs/operations/dashboard`))

        yield* Effect.tryPromise(() =>
          expect(page.getByRole("heading", { level: 1 })).toHaveText("Build a jobs admin dashboard")
        )

        yield* Effect.tryPromise(() => expect(page.getByRole("table")).toHaveCount(2))

        assert(
          A.every(
            yield* Effect.tryPromise(() =>
              page
                .getByRole("table")
                .evaluateAll((tables) => Array.from(tables, (t) => t.scrollWidth <= t.clientWidth))
            ),
            Boolean
          )
        )

        yield* Effect.tryPromise(() =>
          page.locator(".sl-markdown-content").getByRole("link", { name: "local playground" }).click()
        )

        yield* Effect.tryPromise(() =>
          expect(page).toHaveURL(`${origin}/docs/playground#walk-through-a-repair`)
        )

        yield* Effect.tryPromise(() => page.close())
      })
    )

    const page = yield* Effect.tryPromise(() => browser.newPage({ javaScriptEnabled: false }))
    yield* Effect.tryPromise(() => page.goto(origin + "/docs"))
    yield* Effect.tryPromise(() => expect(page.getByRole("heading", { level: 1 })).toBeVisible())

    yield* Effect.tryPromise(() =>
      expect(page.getByRole("heading", { name: "Your first job" })).toBeVisible()
    )

    yield* Effect.tryPromise(() => page.close())
    assert.deepEqual(MutableRef.get(failures), [])

    yield* writeReport(
      `${evidence}/browser.json`,

      {
        desktop: "PASS",
        mobile: "PASS",
        keyboard: "PASS",
        reducedMotion: "PASS",
        noJs: "PASS",
        search: "PASS",
        zoom: "PASS (200%)",
        contrast: "PASS (body text >=4.5:1)",
        errors: MutableRef.get(failures)
      }
    )

    yield* Console.log("PASS: built docs desktop/mobile, keyboard, reduced motion, no-JS and Pagefind search")
  }).pipe(
    Effect.onError(() =>
      writeReport(`${evidence}/browser-failure.json`, { errors: MutableRef.get(failures) }, "").pipe(
        Effect.orDie
      )
    )
  )
})

NodeRuntime.runMain(Effect.scoped(main))
