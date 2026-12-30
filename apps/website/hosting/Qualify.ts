import { createHash } from "node:crypto"
import { readFile, readdir, mkdir, writeFile, lstat } from "node:fs/promises"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { NodeRuntime } from "@effect/platform-node"
import { chromium, expect } from "@playwright/test"
import type axe from "axe-core"
// Finite real Workers asset-layer and Chromium qualification; no cloud writes.
import { assert } from "chai"
import * as Array from "effect/Array"
import * as Boolean from "effect/Boolean"
import * as Cause from "effect/Cause"
import * as Console from "effect/Console"
import * as Effect from "effect/Effect"
import * as Match from "effect/Match"
import * as MutableRef from "effect/MutableRef"
import * as Record from "effect/Record"
import * as Ref from "effect/Ref"
import * as Schema from "effect/Schema"
import * as Str from "effect/String"
import type { Miniflare } from "miniflare"
import * as SharedStyles from "../tests/landing/SharedStyles.ts"
import * as LocalAssets from "./LocalAssets.ts"

declare global {
  interface Window {
    axe: typeof axe
    cspViolations: Array<{ directive: string; blockedURI: string }>
  }
}

const website = fileURLToPath(new URL("../", import.meta.url))
const directory = join(website, "dist/hosting/client")
const evidence = resolve(website, "dist/evidence/hosting")

const canonicalRedirects: Array<readonly [string, string]> = [
  ["/docs/start/tutorial", "/docs"],
  ["/docs/start/installation", "/docs#install"],
  ["/docs/start/first-job", "/docs"],
  ["/docs/reference", "/docs/reference/modules"]
]

const redirects = new Map(
  Array.flatMap(
    canonicalRedirects,
    ([source, target]) =>
      [
        [source, target],
        [`${source}/`, target],
        [`${source}/index.html`, target]
      ] as const
  )
)

const demo = "https://demo.effect-jobs.dev/demo"
const demoPaths = ["/demo", "/demo/"]

const header = (response: Awaited<ReturnType<Miniflare["dispatchFetch"]>>, name: string) => {
  const value = response.headers.get(name)
  assert(value, `Missing ${name}`)

  return value
}

const writeEvidence = Effect.fnUntraced(function* (name: string, value: unknown, newline: boolean = true) {
  const json = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown, { space: 2 }))(value)
  const suffix = Boolean.match(newline, { onTrue: () => "\n", onFalse: () => "" })
  yield* Effect.promise(() => writeFile(join(evidence, name), json + suffix))
})

const readText = (file: string) => Effect.promise(() => readFile(join(directory, file), "utf8"))

const inspectAssets = Effect.gen(function* () {
  yield* Effect.promise(() => mkdir(evidence, { recursive: true }))
  const metadata = yield* Effect.promise(() => readFile(join(website, "dist/hosting-build.json"), "utf8"))

  const build = yield* Schema.decodeEffect(
    Schema.fromJsonString(
      Schema.Struct({ assetsOnly: Schema.Literal(true), directory: Schema.NonEmptyString })
    )
  )(metadata)

  assert.strictEqual(build.directory, directory)
  const files = Array.sort(yield* Effect.promise(() => readdir(directory, { recursive: true })), Str.Order)
  const headers = yield* readText("_headers")

  const redirectRules = Array.sort(
    Array.map(Str.split(Str.trim(yield* readText("_redirects")), "\n"), (line) =>
      Array.join(Str.split(Str.trim(line), /\s+/), " ")
    ),
    Str.Order
  )

  assert.deepEqual(
    redirectRules,
    Array.sort(
      [
        ...Array.map([...redirects], ([source, target]) => `${source} ${target} 301`),
        ...Array.map(demoPaths, (path) => `${path} ${demo} 302`)
      ],
      Str.Order
    )
  )

  const entries = yield* Effect.forEach(
    files,
    Effect.fnUntraced(function* (file: string) {
      const path = join(directory, file)
      const stat = yield* Effect.promise(() => lstat(path))
      assert.strictEqual(stat.isSymbolicLink(), false, file)

      return yield* Effect.gen(function* () {
        assert.match(
          file,
          /^(?:_astro\/|pagefind\/|docs\/|404\.html$|index\.html$|favicon\.(?:svg|ico)$|apple-touch-icon\.png$|robots\.txt$|sitemap(?:-\d+|-index)?\.xml$|_headers$|_redirects$)/
        )

        assert.notMatch(
          file,
          /^(?:api|jobs|demo)(?:\/|$)|(?:^|\/)(?:server|node_modules|\.env|\.alchemy)(?:\/|$)|\.(?:map|ts|tsx|pem|key)$/
        )

        const bytes = yield* Effect.promise(() => readFile(path))
        const sha256 = createHash("sha256").update(bytes).digest("hex")

        yield* Effect.sync(() => {
          const html = bytes.toString()

          Boolean.match(
            ["index.html", "docs/index.html", "docs/operations/dashboard/index.html"].includes(file),
            {
              onFalse: () => undefined,
              onTrue: () => assert.ok(Str.includes(html, `href="${demo}"`), `${file}: live demo link`)
            }
          )

          assert.notMatch(html, /href="\/demo(?:["/#?])|href="\/jobs(?:["/#?])|alpha\.3/)

          Array.forEach(
            Str.matchAll(html, /<script\b([^>]*)>([\s\S]*?)<\/script>/gi),
            ([, attributes = "", body = ""]) => {
              Boolean.match(!!body && !/\bsrc\s*=/.test(attributes), {
                onFalse: () => undefined,
                onTrue: () => {
                  const hash = createHash("sha256").update(body).digest("base64")

                  assert.ok(Str.includes(headers, `'sha256-${hash}'`), `${file}: final inline script hash`)
                }
              })
            }
          )
        }).pipe(Effect.when(Effect.succeed(Str.endsWith(file, ".html"))))

        return { file, size: bytes.length, sha256 }
      }).pipe(Effect.when(Effect.succeed(stat.isFile())))
    })
  )

  const manifest = Array.getSomes(entries)
  yield* writeEvidence("assets-sha256.json", manifest)

  return manifest
})

// oxlint-disable-next-line effecttsgo/unstable-api-usage -- This standalone Node command owns browser and local server shutdown.
NodeRuntime.runMain(
  Effect.scoped(
    Effect.gen(function* () {
      const manifest = yield* inspectAssets

      const htmlFiles = Array.filter(
        Array.map(manifest, (item) => item.file),
        Str.endsWith(".html")
      )

      const mf = yield* Effect.acquireRelease(
        Effect.sync(() => LocalAssets.start(directory)),
        (mf) => Effect.promise(() => mf.dispose())
      )

      const observations = yield* Ref.make<
        Array<{ path: string; status: number; headers?: Record<string, string> }>
      >([])

      const failures = MutableRef.make<string[]>([])

      const recordFailure = (message: string) => {
        MutableRef.update(failures, Array.append(message))
      }

      yield* Effect.gen(function* () {
        const origin = Str.replace(String(yield* Effect.promise(() => mf.ready)), /\/$/, "")

        const request = (path: string, init?: Parameters<Miniflare["dispatchFetch"]>[1]) =>
          Effect.promise(() => mf.dispatchFetch(origin + path, init))

        const routes = Array.map(
          Array.filter(htmlFiles, (file) => file !== "404.html"),
          (file) => ({
            file,
            path: Boolean.match(file === "index.html", {
              onTrue: () => "/",
              onFalse: () => "/" + Str.replace(Str.replace(file, /\/index\.html$/, ""), /\.html$/, "")
            })
          })
        )

        yield* Effect.forEach(
          Array.filter(routes, (route) => !redirects.has(route.path)),
          Effect.fnUntraced(function* ({ file, path }: { file: string; path: string }) {
            const response = yield* request(path)
            assert.strictEqual(response.status, 200, path)
            assert.strictEqual(yield* Effect.promise(() => response.text()), yield* readText(file))
            assert.match(header(response, "content-type"), /^text\/html/)
            const policy = header(response, "content-security-policy")
            assert.match(policy, /script-src 'self' 'wasm-unsafe-eval'/)

            assert.notMatch(policy, /(?:^|\s)'unsafe-eval'|script-src[^;]*'unsafe-inline'/)

            assert.strictEqual(response.headers.get("x-content-type-options"), "nosniff")
            assert.strictEqual(response.headers.get("x-frame-options"), "DENY")
            assert.match(header(response, "cache-control"), /max-age=0/)

            yield* Effect.gen(function* () {
              assert.ok(
                Str.includes(yield* readText(file), `href="https://effect-jobs.dev${path}"`),
                `canonical ${path}`
              )
            }).pipe(Effect.when(Effect.succeed(path !== "/docs/jobs")))

            yield* Ref.update(
              observations,
              Array.append({
                path,
                status: response.status,
                headers: Record.fromEntries(response.headers)
              })
            )
          }),
          { discard: true }
        )

        yield* Effect.forEach(
          redirects,
          Effect.fnUntraced(function* ([source, target]: [string, string]) {
            const response = yield* request(source, { redirect: "manual" })
            assert.strictEqual(response.status, 301, source)

            assert.strictEqual(
              new URL(header(response, "location"), origin).href,
              new URL(target, origin).href
            )

            const destination = new URL(target, origin)
            const html = yield* request(destination.pathname, { redirect: "manual" })
            assert.strictEqual(html.status, 200, target)

            yield* Effect.gen(function* () {
              assert.ok(
                Str.includes(
                  yield* Effect.promise(() => html.text()),
                  `id="${Str.slice(destination.hash, 1)}"`
                ),
                target
              )
            }).pipe(Effect.when(Effect.succeed(destination.hash.length > 0)))
          }),
          { discard: true }
        )

        yield* Effect.forEach(
          demoPaths,
          Effect.fnUntraced(function* (path: string) {
            const query = "?order=ORD-11038"
            const redirect = yield* request(path + query, { redirect: "manual" })
            assert.strictEqual(redirect.status, 302, path)
            assert.strictEqual(header(redirect, "location"), demo + query)
          }),
          { discard: true }
        )

        yield* Effect.forEach(
          [
            "/absent",
            "/docs/absent",
            "/api/jobs",
            "/api/jobs/one",
            "/api/demo/jobs",
            "/jobs",
            "/jobs/private",
            "/demo/private",
            "/.env",
            "/alchemy.run.ts",
            "/_headers",
            "/_redirects",
            "/dist/site/server/entry.mjs"
          ],
          Effect.fnUntraced(function* (path: string) {
            const response = yield* request(path)
            assert.strictEqual(response.status, 404, path)
            assert.strictEqual(yield* Effect.promise(() => response.text()), yield* readText("404.html"))
            yield* Ref.update(observations, Array.append({ path, status: response.status }))
          }),
          { discard: true }
        )

        assert.strictEqual((yield* request("/api/jobs", { method: "POST" })).status, 405)
        const head = yield* request("/docs", { method: "HEAD" })
        assert.strictEqual(head.status, 200)
        assert.strictEqual(yield* Effect.promise(() => head.text()), "")

        yield* Effect.forEach(
          ["/docs/", "/docs/index.html"],
          Effect.fnUntraced(function* (alias: string) {
            const response = yield* request(alias, { redirect: "manual" })
            assert.strictEqual(response.status, 307, alias)
            assert.strictEqual(new URL(header(response, "location"), origin).pathname, "/docs")
          }),
          { discard: true }
        )

        const sitemap = yield* request("/sitemap-0.xml")
        const sitemapText = yield* Effect.promise(() => sitemap.text())
        assert.match(sitemapText, /https:\/\/effect-jobs.dev\/docs/)
        assert.notMatch(sitemapText, /localhost|\/404|\/demo|effect-jobs\.dev\/(?:docs\/)?jobs(?:\/|<)/)
        assert.match(sitemapText, /\/docs\/reference\/modules\/jobs</)

        assert.match(
          yield* request("/robots.txt").pipe(
            Effect.flatMap((response) => Effect.promise(() => response.text()))
          ),
          /Sitemap: https:\/\/effect-jobs.dev\/sitemap-index.xml/
        )

        yield* Effect.forEach(
          Array.filter(manifest, (item) => /\.(?:css|js|wasm|woff2|svg|ico|png)$/.test(item.file)),
          Effect.fnUntraced(function* (file: (typeof manifest)[number]) {
            const response = yield* request("/" + file.file)
            assert.strictEqual(response.status, 200, file.file)

            assert.strictEqual(
              createHash("sha256")
                .update(Buffer.from(yield* Effect.promise(() => response.arrayBuffer())))
                .digest("hex"),
              file.sha256
            )

            yield* Effect.sync(() => {
              assert.strictEqual(response.headers.get("content-type"), "application/wasm")
            }).pipe(Effect.when(Effect.succeed(Str.endsWith(file.file, ".wasm"))))

            yield* Effect.sync(() => {
              assert.match(header(response, "content-type"), /^image\/(?:x-icon|vnd\.microsoft\.icon)$/)
            }).pipe(Effect.when(Effect.succeed(file.file === "favicon.ico")))

            yield* Effect.sync(() => {
              assert.strictEqual(response.headers.get("content-type"), "image/png")
            }).pipe(Effect.when(Effect.succeed(file.file === "apple-touch-icon.png")))

            yield* Effect.sync(() => {
              const cache = header(response, "cache-control")
              assert.match(cache, /max-age=31536000/)
              assert.notMatch(cache, /max-age=0/)
            }).pipe(Effect.when(Effect.succeed(Str.startsWith(file.file, "_astro/"))))
          }),
          { discard: true }
        )

        const browser = yield* Effect.acquireRelease(
          Effect.promise(() => chromium.launch({ headless: true })),
          (browser) => Effect.promise(() => browser.close())
        )

        yield* Effect.forEach(
          [1440, 390],
          Effect.fnUntraced(function* (width: number) {
            const context = yield* Effect.promise(() =>
              browser.newContext({
                viewport: { width, height: 1000 },
                reducedMotion: "reduce"
              })
            )

            const page = yield* Effect.promise(() => context.newPage())
            page.on("pageerror", (error) => recordFailure(error.message))

            page.on("console", (message) => {
              Boolean.match(message.type() === "error", {
                onTrue: () => recordFailure(message.text()),
                onFalse: () => undefined
              })
            })

            yield* Effect.promise(() =>
              page.addInitScript(() => {
                // oxlint-disable-next-line effect-jobs/no-mutation -- Playwright serializes this initialization into each new document.
                window.cspViolations = []

                document.addEventListener("securitypolicyviolation", (event) =>
                  // oxlint-disable-next-line effect-jobs/no-mutating-method -- This serialized browser listener appends to the document’s CSP event log.
                  window.cspViolations.push({
                    directive: event.effectiveDirective,
                    blockedURI: event.blockedURI
                  })
                )
              })
            )

            yield* Effect.promise(() => page.goto(origin + "/"))
            yield* Effect.promise(() => expect(page.locator("h1")).toBeVisible())

            yield* Effect.promise(() =>
              expect(page.locator("[data-next], [data-toggle], [data-step]")).toHaveCount(0)
            )

            const commit = page.getByRole("radio", { name: "Commit", exact: true })
            const rollback = page.getByRole("radio", { name: "Rollback", exact: true })
            yield* Effect.promise(() => expect(commit).toBeChecked())
            yield* Effect.promise(() => expect(page.locator("main")).toHaveAttribute("data-result", "saved"))
            yield* Effect.promise(() => expect(page.locator("#rows tbody tr:visible")).toHaveCount(2))
            yield* Effect.promise(() => rollback.check())
            yield* Effect.promise(() => expect(rollback).toBeChecked())

            yield* Effect.promise(() =>
              expect(page.locator("main")).toHaveAttribute("data-result", "rolled-back")
            )

            yield* Effect.promise(() => expect(page.locator("#rows tbody tr:visible")).toHaveCount(0))
            yield* Effect.promise(() => expect(page.locator("#handler .received-job")).toBeHidden())
            yield* Effect.promise(() => commit.check())
            yield* Effect.promise(() => expect(page.locator("main")).toHaveAttribute("data-result", "saved"))
            yield* Effect.promise(() => expect(page.locator("#rows tbody tr:visible")).toHaveCount(2))
            yield* Effect.promise(() => expect(page.locator("#handler .received-job")).toBeVisible())

            assert.strictEqual(
              yield* Effect.promise(() =>
                page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)
              ),
              true
            )

            yield* Effect.promise(() =>
              page.screenshot({
                path: join(evidence, `landing-${width}.png`),
                fullPage: true
              })
            )

            assert.deepEqual(yield* Effect.promise(() => page.evaluate(() => window.cspViolations)), [])
            yield* Effect.promise(() => page.goto(origin + "/docs"))

            assert.strictEqual(
              yield* Effect.promise(() =>
                page.locator(".ej-header").evaluate((element) => getComputedStyle(element).display)
              ),
              "flex",
              "shared StyleX header layout"
            )

            assert.strictEqual(
              yield* Effect.promise(() =>
                page
                  .locator(".ej-wordmark")
                  .evaluate((element) => getComputedStyle(element).textDecorationLine)
              ),
              "none",
              "shared StyleX wordmark"
            )

            yield* Effect.gen(function* () {
              const header = yield* Effect.promise(() => page.locator(".ej-header").boundingBox())
              const tools = yield* Effect.promise(() => page.locator(".ej-header-tools").boundingBox())

              assert.ok(
                header && tools && tools.x > width / 2 && tools.y < header.y + header.height,
                "header tools stay in the navigation row"
              )
            }).pipe(Effect.when(Effect.succeed(width === 1440)))

            // Reproduce the missing-styles failure in the browser: this oracle must
            // reject the previously unstyled header before restoring the same asset.
            yield* Effect.promise(() =>
              SharedStyles.inspect(page, directory, join(evidence, `${width}-docs-shared-disabled.png`))
            )

            yield* Effect.promise(() => page.keyboard.press("Tab"))

            yield* Effect.promise(() =>
              expect(page.getByRole("link", { name: "Skip to content" })).toBeFocused()
            )

            yield* Effect.promise(() => page.getByRole("button", { name: "Search", exact: true }).click())
            yield* Effect.promise(() => page.locator("#starlight__search input").fill("durable"))

            yield* Effect.promise(() =>
              expect(page.locator(".pagefind-ui__result-link").first()).toBeVisible()
            )

            yield* Effect.promise(() => page.keyboard.press("Escape"))
            yield* Effect.promise(() => expect(page.getByRole("dialog")).not.toBeVisible())

            yield* Effect.promise(() =>
              expect(page.getByRole("button", { name: "Search", exact: true })).toBeFocused()
            )

            assert.strictEqual(
              yield* Effect.promise(() =>
                page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)
              ),
              true
            )

            assert.deepEqual(yield* Effect.promise(() => page.evaluate(() => window.cspViolations)), [])

            yield* Effect.promise(() =>
              page.screenshot({ path: join(evidence, `docs-${width}.png`), fullPage: true })
            )

            // Axe is test-only injection, independent of production assets and CSP.
            const axe = yield* Effect.promise(() =>
              readFile(resolve(website, "../../node_modules/axe-core/axe.min.js"), "utf8")
            )

            yield* Effect.promise(() => page.evaluate(axe))

            const violations = yield* Effect.promise(() =>
              page.evaluate(() =>
                window.axe
                  .run(document, {
                    runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21aa"] }
                  })
                  .then((result) => result.violations)
              )
            )

            const accessibility = Array.map(violations, (violation) => ({
              id: violation.id,
              impact: violation.impact,
              nodes: Array.map(violation.nodes, (node) => node.target)
            }))

            assert.deepEqual(accessibility, [], `docs accessibility at ${width}`)
            yield* Effect.promise(() => page.goto(origin + "/docs/start/tutorial"))
            yield* Effect.promise(() => expect(page.locator("job-visual").first()).toBeVisible())
            assert.deepEqual(yield* Effect.promise(() => page.evaluate(() => window.cspViolations)), [])
            yield* Effect.promise(() => context.close())
          }),
          { discard: true }
        )

        const noJs = yield* Effect.promise(() =>
          browser.newContext({
            javaScriptEnabled: false,
            viewport: { width: 390, height: 844 }
          })
        )

        yield* Effect.forEach(
          ["/", "/docs", "/docs/start/first-job", "/docs/playground"],
          Effect.fnUntraced(function* (path: string) {
            const page = yield* Effect.promise(() => noJs.newPage())
            yield* Effect.promise(() => page.goto(origin + path))
            yield* Effect.promise(() => expect(page.locator("h1")).toBeVisible())

            assert.strictEqual(
              yield* Effect.promise(() =>
                page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)
              ),
              true
            )

            yield* Effect.promise(() => page.close())
          }),
          { discard: true }
        )

        yield* Effect.promise(() => noJs.close())
        assert.deepEqual(MutableRef.get(failures), [])

        yield* writeEvidence("results.json", {
          status: "PASS",
          htmlRoutes: htmlFiles.length - 1,
          assets: manifest.length,
          observations: yield* Ref.get(observations),
          browser: [
            "desktop",
            "mobile",
            "search/WASM",
            "landing hydrated Commit/Rollback; retired controls intentionally absent",
            "docs islands",
            "keyboard",
            "reduced motion",
            "no-JS",
            "WCAG axe"
          ],
          errors: MutableRef.get(failures)
        })

        yield* Console.log(
          "PASS: native Workers assets routes/404/headers/CSP, Chromium desktop/mobile/search/islands/accessibility"
        )
      }).pipe(
        Effect.tapCause((cause) =>
          Effect.gen(function* () {
            const error = Cause.squash(cause)

            const message = Match.value(error).pipe(
              Match.when(Match.instanceOf(Error), (e) => e.message),
              Match.orElse((value) => String(value))
            )

            yield* writeEvidence(
              "failure.json",
              { message, failures: MutableRef.get(failures), observations: yield* Ref.get(observations) },
              false
            )

            yield* Console.error(MutableRef.get(failures))
          })
        )
      )
    })
  )
)
