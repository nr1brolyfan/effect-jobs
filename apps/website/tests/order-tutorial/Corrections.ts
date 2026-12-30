import { createHash } from "node:crypto"
import { readFileSync, readdirSync, mkdirSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { NodeRuntime } from "@effect/platform-node"
import { chromium, expect } from "@playwright/test"
import { assert } from "chai"
import * as Arr from "effect/Array"
import * as Bool from "effect/Boolean"
import * as Config from "effect/Config"
import * as Console from "effect/Console"
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import * as HttpClient from "effect/http/HttpClient"
import * as MutableList from "effect/MutableList"
import * as Option from "effect/Option"
import * as Record from "effect/Record"
import * as Ref from "effect/Ref"
import * as Schema from "effect/Schema"
import * as String from "effect/String"
import { extractRegion, addedLines } from "../../src/components/docs/ExtractExample.ts"

// Finite browser qualification of the live, immutable corrected preview.
const root = resolve(import.meta.dirname, "../../../..")

class ServedAssetError extends Data.TaggedError("ServedAssetError")<{
  readonly message: string
  readonly cause: unknown
}> {}

const main = Effect.gen(function* () {
  const origin = yield* Config.String("DOCS_CORRECTIONS_URL")
  assert(origin, "DOCS_CORRECTIONS_URL must identify the served candidate")

  const output = resolve(
    root,
    yield* Config.String("DOCS_CORRECTIONS_EVIDENCE").pipe(
      Config.withDefault("apps/website/dist/evidence/corrections-browser")
    )
  )

  mkdirSync(output, { recursive: true })
  const built = join(root, "apps/website/dist/site")
  const hash = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex")

  type Receipt = {
    origin: string
    served: Record<string, string>
    views: Array<{
      route: string
      width: number
      screenshots: string[]
      copy: boolean
      highlight: boolean
    }>
    details: Array<{ route: string; width: number; title: string | null; keyboard: string }>
    aliases: string[]
    codeStages?: unknown
    intro: Array<{ width: number; javaScript: boolean } & Effect.Success<ReturnType<typeof inspectIntro>>>
  }

  // Verify every asset, including search index and styles, rather than only the H1.
  const files = Arr.filter(
    readdirSync(built, { recursive: true, encoding: "utf8" }),
    (file) => !String.endsWith(file, "/") && /\.[^/]+$/.test(file)
  )

  const served = yield* Effect.forEach(
    files,
    Effect.fnUntraced(function* (file) {
      const local = readFileSync(join(built, file))

      // Keep the same deadline through headers and complete body consumption.
      const bytes = yield* Effect.gen(function* () {
        const response = yield* HttpClient.get(origin + "/" + file)
        yield* Effect.try(() => assert.strictEqual(response.status, 200))

        return Buffer.from(yield* response.arrayBuffer)
      }).pipe(
        Effect.timeout("10 seconds"),
        Effect.mapError(
          (cause) => new ServedAssetError({ message: `Could not read served asset ${file}`, cause })
        )
      )

      const digest = hash(bytes)
      assert.strictEqual(digest, hash(local), file + ": exact served bytes")

      return [file, digest] as const
    })
  )

  const inspectIntro = Effect.fnUntraced(function* (page: import("@playwright/test").Page) {
    const list = page.locator(".sl-markdown-content > ol").filter({ hasText: "Dual-write problem" })
    assert.strictEqual(yield* Effect.promise(() => list.locator(":scope > li").count()), 3)

    const names = [
      "Dual-write problem",
      "A slow provider means a long loading screen",
      "The request owns work that can wait"
    ]

    yield* Effect.forEach(
      names,
      Effect.fnUntraced(function* (name, index) {
        const item = list.locator(":scope > li").nth(index)

        yield* Effect.promise(() =>
          expect(item.locator("strong").filter({ hasText: name }).first()).toBeVisible()
        )

        assert.strictEqual(yield* Effect.promise(() => item.locator("xpath=ancestor::details").count()), 0)
      })
    )

    const text = String.replace(yield* Effect.promise(() => list.innerText()), /\s+/g, " ")

    Arr.forEach(
      [
        "dual-write problem",
        "not one atomic operation",
        "application crashes between them",
        "email provider rejects the send",
        "Even a healthy provider can be slow",
        "already saved",
        "does not mean the order failed",
        "loading screen for many seconds",
        "poor checkout experience",
        "not immediate email delivery",
        "durable background work",
        "detached in-process task"
      ],
      (phrase) => {
        assert(String.includes(text, phrase), phrase)
      }
    )

    const geometry = yield* Effect.promise(() =>
      list.evaluate((element) => {
        const example = element.parentElement?.querySelector('.expressive-code:has(pre[data-language="ts"])')

        return {
          overflow: document.documentElement.scrollWidth > innerWidth,
          items: Array.from(element.children, (item) => {
            const heading = item.querySelector("strong")
            const paragraph = item.querySelector("p:nth-of-type(2)")

            return (
              heading &&
              paragraph &&
              (() => {
                const h = heading.getBoundingClientRect()
                const p = paragraph.getBoundingClientRect()

                const style = getComputedStyle(paragraph)

                return {
                  top: h.top,
                  headingBottom: h.bottom,
                  proseTop: p.top,
                  bottom: p.bottom,
                  whiteSpace: style.whiteSpace,
                  textWrap: style.textWrap,
                  breaks: paragraph.querySelectorAll("br").length
                }
              })()
            )
          }),
          followsCode: Boolean(
            example && example.compareDocumentPosition(element) & Node.DOCUMENT_POSITION_FOLLOWING
          )
        }
      })
    )

    assert.strictEqual(geometry.overflow, false)
    assert.strictEqual(geometry.followsCode, true, "problems follow the checked example")

    Arr.forEach(geometry.items, (item, index) => {
      assert(item, "Missing problem heading or description")
      assert(item.proseTop >= item.headingBottom)

      const previous = geometry.items[index - 1]
      assert(index === 0 || (previous && item.top > previous.bottom), "separated problems")

      assert.strictEqual(item.whiteSpace, "normal")
      assert.strictEqual(item.textWrap, "wrap")
      assert.strictEqual(item.breaks, 0)
    })

    const article = String.replace(
      yield* Effect.promise(() => page.locator(".sl-markdown-content").innerText()),
      /\s+/g,
      " "
    )

    Arr.forEach(
      [
        "one PostgreSQL transaction on the same client",
        "acknowledged commit",
        "worker makes the external call separately",
        "not the database and external email",
        "not exactly-once",
        "external idempotency and uncertain outcomes"
      ],
      (phrase) => {
        assert(String.includes(article, phrase), phrase)
      }
    )

    return geometry
  })

  const receipt = yield* Ref.make<Receipt>({
    origin,
    served: Record.fromEntries(served),
    views: [],
    details: [],
    aliases: [],
    intro: []
  })

  const browser = yield* Effect.acquireRelease(
    Effect.promise(() => chromium.launch({ headless: true })),
    (browser) =>
      Effect.gen(function* () {
        yield* Effect.promise(() => browser.close())

        const json = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown, { space: 2 }))(
          yield* Ref.get(receipt)
        ).pipe(Effect.orDie)

        writeFileSync(join(output, "receipt.json"), json + "\n")
      })
  )

  const navigation = yield* Effect.promise(() => browser.newPage({ viewport: { width: 1440, height: 1000 } }))
  yield* Effect.promise(() => navigation.context().grantPermissions(["clipboard-read", "clipboard-write"]))
  yield* Effect.promise(() => navigation.goto(origin + "/docs"))
  yield* Effect.promise(() => navigation.getByRole("link", { name: "Getting Started", exact: true }).click())
  yield* Effect.promise(() => navigation.waitForLoadState("domcontentloaded"))
  assert.strictEqual(String.replace(new URL(navigation.url()).pathname, /\/$/, ""), "/docs")

  yield* Effect.promise(() =>
    expect(navigation.getByRole("heading", { level: 1 })).toHaveText("Getting Started")
  )

  const headings = yield* Effect.promise(() =>
    navigation.locator(".sl-markdown-content h2").allTextContents()
  )

  assert.deepEqual(Arr.take(headings, 4), ["Overview", "Prerequisites", "Install", "Your first job"])

  assert.deepEqual(
    Arr.map(
      Arr.filter(headings, (h) => /^\d\./.test(h)),
      (h) => Number(h[0])
    ),
    [1, 2, 3, 4, 5, 6]
  )

  const firstCode = navigation.locator('.expressive-code:has(pre[data-language="ts"])').first()
  yield* Effect.promise(() => expect(firstCode).toContainText("Inline.ts"))
  yield* Effect.promise(() => expect(firstCode).toContainText("export const placeOrder"))
  yield* Effect.promise(() => expect(firstCode).toContainText("yield* send(id)"))
  yield* Effect.promise(() => expect(firstCode).not.toContainText("WithoutJobs"))
  const panels = navigation.locator(".expressive-code")

  yield* Effect.promise(() =>
    expect(
      navigation.getByRole("table").filter({
        has: navigation.getByRole("columnheader", { name: "Owner", exact: true })
      })
    ).toHaveCount(0)
  )

  const contract = panels.filter({ hasText: "export const Confirm" }).first()
  yield* Effect.promise(() => expect(contract.locator(".ec-line.ins")).toHaveCount(0))
  yield* Effect.promise(() => expect(contract.locator("xpath=ancestor::details")).toHaveCount(0))
  const invoice = panels.filter({ hasText: "Invoice.handle" })
  yield* Effect.promise(() => expect(invoice).toContainText("Deliver.submit"))
  yield* Effect.promise(() => expect(invoice).toContainText("Jobs.transaction"))

  const stages = [
    ["Inline.ts", "request", "request", [1, 2, 3, 5, 6, 7, 8, 9, 11, 13, 14, 15, 17, 18]],
    ["PlaceOrder.ts", "request", "both", [1, 5, 8, 9, 10, 12, 16]]
  ] as const

  const marked = panels.filter({ has: navigation.locator(".ec-line.ins") })
  yield* Effect.promise(() => expect(marked).toHaveCount(stages.length))

  const code = (name: string, region: string) =>
    extractRegion(readFileSync(join(root, "apps/website/examples/docs/orders", name), "utf8"), region)

  yield* Effect.forEach(
    stages,
    Effect.fnUntraced(function* ([beforeFile, beforeRegion, region, expectedLines], index) {
      const before = code(beforeFile, beforeRegion)
      const after = code("PlaceOrder.ts", region)
      const panel = marked.nth(index)
      yield* Effect.promise(() => expect(panel.locator(".title")).toHaveText("PlaceOrder.ts"))

      const rendered = yield* Effect.promise(() =>
        panel.locator(".ec-line").evaluateAll((lines) =>
          Array.from(lines, (line, i) => {
            const code = line.querySelector(".code")

            return {
              added: line.classList.contains("ins"),
              number: i + 1,
              text: code?.textContent
            }
          })
        )
      )

      const texts = Arr.map(rendered, (line) => {
        assert.isDefined(line.text, `Missing code at line ${line.number}`)

        return String.replaceAll(String.replaceAll(line.text, "\u200b", ""), "\n", "")
      })

      assert.strictEqual(Arr.join(texts, "\n"), after)
      assert.deepEqual<ReadonlyArray<number>>(addedLines(before, after), expectedLines)

      assert.deepEqual<ReadonlyArray<number>>(
        Arr.map(
          Arr.filter(rendered, (line) => line.added),
          (line) => line.number
        ),
        expectedLines
      )

      yield* Effect.promise(() => panel.getByRole("button", { name: "Copy to clipboard" }).click())

      assert.strictEqual(
        yield* Effect.promise(() => navigation.evaluate(() => navigator.clipboard.readText())),
        after
      )
    })
  )

  yield* Ref.update(receipt, (r) => ({ ...r, codeStages: stages }))
  const article = yield* Effect.promise(() => navigation.locator(".sl-markdown-content").innerText())
  const position = (needle: string) => Option.getOrElse(String.indexOf(article, needle), () => -1)
  assert(position("yield* send(id)") < position("detached in-process"))
  assert(position("detached in-process") < position("export const Confirm"))
  assert(String.includes(article, "onConflictDoNothing"))
  assert(String.includes(article, "OrderConflict"))
  assert(String.includes(article, "create-only"))
  // Flat navigation, native accordions only inside the article.
  assert.strictEqual(yield* Effect.promise(() => navigation.locator(".ej-nav-group details").count()), 0)
  const panelText = () => navigation.locator(".expressive-code pre").allTextContents()
  const canonicalPanels = yield* Effect.promise(() => panelText())

  yield* Effect.forEach(
    ["/docs/start/first-job", "/docs/start/first-job/", "/docs/start/tutorial/"],
    Effect.fnUntraced(function* (path) {
      yield* Effect.promise(() => navigation.goto(origin + path))
      // The static redirect changes the URL before the final article finishes parsing.
      yield* Effect.promise(() => navigation.waitForURL(/\/docs\/?$/, { waitUntil: "domcontentloaded" }))

      yield* Effect.promise(() =>
        expect(navigation.locator('[id="2-handle-the-job-in-the-worker"]')).toHaveCount(1)
      )

      assert.deepEqual(yield* Effect.promise(() => panelText()), canonicalPanels)
      yield* Ref.update(receipt, (r) => ({ ...r, aliases: Arr.append(r.aliases, path) }))
    })
  )

  yield* Effect.promise(() => navigation.close())

  yield* Effect.forEach(
    [1920, 1440, 1024, 390],
    Effect.fnUntraced(function* (width) {
      yield* Effect.forEach(
        ["", "persistence/transactions"],
        Effect.fnUntraced(function* (route) {
          const page = yield* Effect.promise(() =>
            browser.newPage({
              viewport: {
                width,
                height: Bool.match(width < 500, { onTrue: () => 844, onFalse: () => 1000 })
              },
              reducedMotion: "reduce"
            })
          )

          const errors = MutableList.make<string>()
          page.on("pageerror", (error) => MutableList.append(errors, error.message))
          const response = yield* Effect.promise(() => page.goto(origin + "/docs/" + route))
          assert(response)
          assert.strictEqual(response.status(), 200)
          yield* Effect.promise(() => page.evaluate(() => document.fonts.ready))
          const title = String.replaceAll(route || "getting-started", "/", "-") + "-" + width

          yield* Effect.when(
            Effect.gen(function* () {
              const changed = page
                .locator(".expressive-code")
                .filter({ has: page.locator(".ec-line.ins") })
                .first()

              yield* Effect.promise(() => changed.screenshot({ path: join(output, title + "-diff.png") }))

              assert.strictEqual(
                yield* Effect.promise(() =>
                  page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)
                ),
                true
              )

              const marker = changed.locator(".ec-line.ins").first()

              const markerStyle = yield* Effect.promise(() =>
                marker.evaluate((line) => {
                  const code = line.querySelector(".code")

                  return (
                    code && {
                      background: getComputedStyle(line).backgroundColor,
                      indicator: getComputedStyle(code, "::before").content
                    }
                  )
                })
              )

              assert(markerStyle, "Missing code in highlighted line")
              assert.notStrictEqual(markerStyle.indicator, "none", "non-color addition indicator")
              const intro = yield* inspectIntro(page)

              const problems = page
                .locator(".sl-markdown-content > ol")
                .filter({ hasText: "Dual-write problem" })

              const viewport = page.viewportSize()
              // Fit the complete list so fixed mobile chrome cannot cover its final lines.
              const bounds = yield* Effect.promise(() => problems.boundingBox())
              assert(bounds && viewport)

              yield* Effect.promise(() =>
                page.setViewportSize({
                  width,
                  height: Math.max(viewport.height, Math.ceil(bounds.height) + 300)
                })
              )

              yield* Effect.promise(() =>
                problems.screenshot({ path: join(output, title + "-problems.png") })
              )

              yield* Effect.promise(() => page.setViewportSize(viewport))

              yield* Ref.update(receipt, (r) => ({
                ...r,
                intro: Arr.append(r.intro, { width, javaScript: true, ...intro })
              }))

              yield* Effect.promise(() => page.evaluate(() => scrollTo(0, 0)))
            }),
            Effect.succeed(!route)
          )

          yield* Effect.promise(() => page.screenshot({ path: join(output, title + "-top.png") }))

          const middle = page.locator(".sl-markdown-content h2").filter({
            hasText: Bool.match(route !== "", { onTrue: () => "Try replay", onFalse: () => "3. Add" })
          })

          yield* Effect.promise(() =>
            middle.evaluate((element) => {
              element.scrollIntoView()
              scrollBy(0, -145)
            })
          )

          yield* Effect.promise(() => page.screenshot({ path: join(output, title + "-mid.png") }))
          const summaries = page.locator(".sl-markdown-content details > summary")

          const checkSummary = Effect.fnUntraced(function* (i: number): Effect.fn.Return<void> {
            const count = yield* Effect.promise(() => summaries.count())

            yield* Effect.when(
              Effect.gen(function* () {
                const summary = summaries.nth(i)
                const details = summary.locator("..")
                assert.strictEqual(yield* Effect.promise(() => details.getAttribute("open")), null)
                yield* Effect.promise(() => summary.focus())
                yield* Effect.promise(() => expect(summary).toBeFocused())
                yield* Effect.promise(() => page.keyboard.press("Enter"))
                yield* Effect.promise(() => expect(details).toHaveAttribute("open", ""))

                assert.strictEqual(
                  yield* Effect.promise(() =>
                    page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)
                  ),
                  true
                )

                yield* Effect.promise(() => page.keyboard.press("Space"))
                assert.strictEqual(yield* Effect.promise(() => details.getAttribute("open")), null)

                const summaryTitle = yield* Effect.promise(() => summary.textContent())

                yield* Ref.update(receipt, (r) => ({
                  ...r,
                  details: Arr.append(r.details, {
                    route,
                    width,
                    title: summaryTitle,
                    keyboard: "Enter opens; Space closes"
                  })
                }))

                yield* checkSummary(i + 1)
              }),
              Effect.succeed(i < count)
            )
          })

          yield* checkSummary(0)

          const replay = summaries.filter({ hasText: "Matching replay returns" })
          yield* Effect.promise(() => replay.focus())
          yield* Effect.promise(() => page.keyboard.press("Enter"))
          const replayPanel = replay.locator("..").locator(".expressive-code")

          yield* Effect.promise(() =>
            replayPanel.evaluate((element) => {
              element.scrollIntoView()
              scrollBy(0, -145)
            })
          )

          yield* Effect.promise(() => expect(replayPanel).toContainText("first.id === repeated.id"))

          assert(
            (yield* Effect.promise(() => replayPanel.locator(".code span[style]").count())) > 0,
            "syntax highlighting remains"
          )

          yield* Effect.promise(() => page.context().grantPermissions(["clipboard-read", "clipboard-write"]))
          yield* Effect.promise(() => replayPanel.getByRole("button", { name: "Copy to clipboard" }).click())
          const copied = yield* Effect.promise(() => page.evaluate(() => navigator.clipboard.readText()))
          assert(String.includes(copied, "first.id === repeated.id"))
          yield* Effect.promise(() => page.screenshot({ path: join(output, title + "-code.png") }))
          assert.deepEqual(MutableList.toArray(errors), [])

          yield* Ref.update(receipt, (r) => ({
            ...r,
            views: Arr.append(r.views, {
              route,
              width,
              screenshots: ["top", "mid", "code"],
              copy: true,
              highlight: true
            })
          }))

          yield* Effect.promise(() => page.close())

          const noJs = yield* Effect.promise(() =>
            browser.newPage({
              javaScriptEnabled: false,
              viewport: { width, height: 1000 }
            })
          )

          yield* Effect.promise(() => noJs.goto(origin + "/docs/" + route))

          yield* Effect.when(
            Effect.gen(function* () {
              const intro = yield* inspectIntro(noJs)

              yield* Ref.update(receipt, (r) => ({
                ...r,
                intro: Arr.append(r.intro, { width, javaScript: false, ...intro })
              }))

              assert.strictEqual(yield* Effect.promise(() => noJs.locator(".ej-code-stage").count()), 0)

              assert.strictEqual(
                yield* Effect.promise(() =>
                  noJs
                    .locator(".expressive-code")
                    .filter({ hasText: "export const Confirm" })
                    .first()
                    .locator(".ec-line.ins")
                    .count()
                ),
                0
              )

              assert((yield* Effect.promise(() => noJs.locator(".ec-line.ins").count())) > 0)
            }),
            Effect.succeed(!route)
          )

          const summary = noJs.locator("summary").filter({ hasText: "Matching replay returns" })
          yield* Effect.promise(() => summary.focus())
          yield* Effect.promise(() => noJs.keyboard.press("Enter"))
          yield* Effect.promise(() => expect(summary.locator("..")).toHaveAttribute("open", ""))
          yield* Effect.promise(() => expect(summary.locator("..").locator(".expressive-code")).toBeVisible())
          yield* Effect.promise(() => noJs.keyboard.press("Space"))
          assert.strictEqual(yield* Effect.promise(() => summary.locator("..").getAttribute("open")), null)
          yield* Effect.promise(() => noJs.close())
        })
      )
    })
  )

  yield* Console.log(
    "PASS: actual sidebar step 1, contract and invoice handoff, heading order, legacy aliases, exact served assets, keyboard/noJS details, copy/highlight, 24 screenshots"
  )
})

const program = main.pipe(Effect.scoped, Effect.provide(FetchHttpClient.layer))

NodeRuntime.runMain(program)
