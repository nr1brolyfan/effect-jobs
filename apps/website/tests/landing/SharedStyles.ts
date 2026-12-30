import { createHash } from "node:crypto"
import { readFile, readdir } from "node:fs/promises"
import { resolve } from "node:path"
import { expect, type Page } from "@playwright/test"
import { assert } from "chai"
import * as Arr from "effect/Array"
import * as Boolean from "effect/Boolean"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as String from "effect/String"

export const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex")

export const inspect = (page: Page, directory: string, screenshot: string, before = false) =>
  // oxlint-disable-next-line effect-jobs/no-run-effect -- Standalone landing scripts consume this Promise API.
  Effect.runPromise(
    Effect.gen(function* () {
      const assets = yield* Effect.promise(() => readdir(resolve(directory, "_astro")))
      const playback = Arr.filter(assets, (file) => /^Playback\.[^/]+\.css$/.test(file))
      assert.strictEqual(playback.length, 1, "One real Playback extraction recipient")
      const href = "/_astro/" + playback[0]
      const bytes = yield* Effect.promise(() => readFile(resolve(directory, "." + href)))
      const sharedAsset = { href, bytes: bytes.length, sha256: sha(bytes) }

      const linked = yield* Effect.promise(() =>
        page
          .locator('link[rel="stylesheet"]')
          .evaluateAll((nodes) => Array.from(nodes, (node) => node.getAttribute("href")))
      )

      assert.strictEqual(Arr.filter(linked, (value) => value === href).length, 1)
      const response = yield* Effect.promise(() => page.request.get(new URL(href, page.url()).href))
      assert.strictEqual(response.status(), 200)
      assert.strictEqual(sha(yield* Effect.promise(() => response.body())), sharedAsset.sha256)

      const styles = Effect.promise(() =>
        page.evaluate(() => {
          const header = document.querySelector(".ej-header")
          const wordmark = document.querySelector(".ej-wordmark")

          // oxlint-disable-next-line effect-jobs/no-if -- Serialized page code branches on browser DOM and CSSOM values.
          if (!header || !wordmark) {
            // oxlint-disable-next-line effect-jobs/no-throw -- Playwright must reject evaluation when required page evidence is missing.
            throw new Error("Missing site header or wordmark")
          }

          return {
            header: getComputedStyle(header).display,
            wordmark: getComputedStyle(wordmark).textDecorationLine
          }
        })
      )

      const actual = yield* styles
      const expected = { header: "flex", wordmark: "none" }

      return yield* Boolean.match(before, {
        onTrue: () =>
          Effect.gen(function* () {
            assert.deepEqual(actual, { header: "block", wordmark: "underline" })

            const classes = yield* Effect.promise(() =>
              page.locator(".ej-header").evaluate((node) => Array.from(node.classList))
            )

            const candidates = yield* Effect.filter(
              Arr.filter(assets, (name) => String.endsWith(name, ".css") && name !== playback[0]),
              Effect.fnUntraced(function* (file: string) {
                const css = yield* Effect.promise(() => readFile(resolve(directory, "_astro", file), "utf8"))

                return (
                  Arr.some(classes, (name) => String.includes(css, "." + name)) && /display:\s*flex/.test(css)
                )
              })
            )

            const positiveAsset =
              Option.getOrUndefined(
                Arr.findFirst(candidates, (file) => String.startsWith(file, "TransactionFlow."))
              ) ?? candidates[0]

            assert(positiveAsset)
            yield* Effect.promise(() => page.addStyleTag({ url: "/_astro/" + positiveAsset }))
            const positiveControl = yield* styles
            assert.deepEqual(positiveControl, expected)

            return { sharedAsset, linked, actual, positiveAsset, positiveControl }
          }),
        onFalse: () =>
          Effect.gen(function* () {
            assert.deepEqual(actual, expected)

            const rules = yield* Effect.promise(() =>
              page.evaluate((sharedHref) => {
                // oxlint-disable-next-line effecttsgo/prefer-effect-array -- Serialized Playwright callback has only browser built-ins.
                const sheet = Array.from(document.styleSheets).find((value) =>
                  // oxlint-disable-next-line effecttsgo/prefer-effect-string -- Serialized Playwright callback has only browser built-ins.
                  value.href?.endsWith(sharedHref)
                )

                // oxlint-disable-next-line effect-jobs/no-if -- Serialized page code branches on browser DOM and CSSOM values.
                if (!sheet) {
                  // oxlint-disable-next-line effect-jobs/no-throw -- Playwright must reject evaluation when required page evidence is missing.
                  throw new Error(`Missing stylesheet ${sharedHref}`)
                }

                const header = document.querySelector(".ej-header")
                const wordmark = document.querySelector(".ej-wordmark")

                // oxlint-disable-next-line effect-jobs/no-if -- Serialized page code branches on browser DOM and CSSOM values.
                if (!header || !wordmark) {
                  // oxlint-disable-next-line effect-jobs/no-throw -- Playwright must reject evaluation when required page evidence is missing.
                  throw new Error("Missing site header or wordmark")
                }

                type Rule = { selector: string; header: boolean; wordmark: boolean }

                const visit = (rules: CSSRuleList): Rule[] =>
                  // oxlint-disable-next-line effecttsgo/prefer-effect-array -- CSSOM traversal runs in the isolated page.
                  Array.from(rules).flatMap((rule) => {
                    const nested = () => {
                      // oxlint-disable-next-line effect-jobs/no-if -- Only CSS grouping rules expose nested browser rules.
                      if ("cssRules" in rule && rule.cssRules instanceof CSSRuleList) {
                        return visit(rule.cssRules)
                      }

                      return []
                    }

                    // oxlint-disable-next-line effect-jobs/no-if -- Only CSSStyleRule has selectors to match in the page.
                    if (rule instanceof CSSStyleRule) {
                      return [
                        {
                          selector: rule.selectorText,
                          header: header.matches(rule.selectorText) && rule.style.display === "flex",
                          wordmark:
                            wordmark.matches(rule.selectorText) && rule.style.textDecorationLine === "none"
                        },
                        ...nested()
                      ]
                    }

                    return nested()
                  })

                return visit(sheet.cssRules)
              }, href)
            )

            const actualSharedRules = Arr.flatMap(rules, ({ selector, header, wordmark }) =>
              Arr.filter(
                [
                  { role: "header", selector, declaration: "display: flex" },
                  { role: "wordmark", selector, declaration: "text-decoration-line: none" }
                ],
                (rule) => (rule.role === "header" && header) || (rule.role === "wordmark" && wordmark)
              )
            )

            assert(Arr.some(actualSharedRules, (rule) => rule.role === "header"))
            assert(Arr.some(actualSharedRules, (rule) => rule.role === "wordmark"))
            const link = page.locator(`link[rel="stylesheet"][href="${href}"]`)

            yield* Effect.promise(() =>
              link.evaluate((node: HTMLLinkElement) => {
                // oxlint-disable-next-line effect-jobs/no-mutation -- Playwright must toggle the live stylesheet for this control.
                node.disabled = true
              })
            )

            yield* Effect.promise(() => expect(page.locator(".ej-header")).not.toHaveCSS("display", "flex"))
            const disabled = yield* styles
            assert.notStrictEqual(disabled.header, "flex", "Actual linked extraction CSS must be necessary")
            yield* Effect.promise(() => page.screenshot({ path: screenshot, fullPage: true }))

            yield* Effect.promise(() =>
              link.evaluate((node: HTMLLinkElement) => {
                // oxlint-disable-next-line effect-jobs/no-mutation -- Playwright must toggle the live stylesheet for this control.
                node.disabled = false
              })
            )

            yield* Effect.promise(() => expect(page.locator(".ej-header")).toHaveCSS("display", "flex"))
            const restored = yield* styles
            assert.deepEqual(restored, expected)

            return { sharedAsset, linked, actual, actualSharedRules, disabled, restored }
          })
      })
    })
  )
