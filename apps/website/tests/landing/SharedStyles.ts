import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { readFile, readdir } from "node:fs/promises"
import { resolve } from "node:path"
import { expect, type Page } from "@playwright/test"

export const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex")

export const inspect = async (page: Page, directory: string, screenshot: string, before = false) => {
  const assets = await readdir(resolve(directory, "_astro"))
  const playback = assets.filter((file) => /^Playback\.[^/]+\.css$/.test(file))
  assert.equal(playback.length, 1, "One real Playback extraction recipient")
  const href = "/_astro/" + playback[0]
  const bytes = await readFile(resolve(directory, "." + href))
  const sharedAsset = { href, bytes: bytes.length, sha256: sha(bytes) }

  const linked = await page
    .locator('link[rel="stylesheet"]')
    .evaluateAll((nodes) => nodes.map((node) => node.getAttribute("href")))

  assert.equal(linked.filter((value) => value === href).length, 1)
  const response = await page.request.get(new URL(href, page.url()).href)
  assert.equal(response.status(), 200)
  assert.equal(sha(await response.body()), sharedAsset.sha256)

  const styles = () =>
    page.evaluate(() => {
      const header = document.querySelector(".ej-header")
      const wordmark = document.querySelector(".ej-wordmark")

      if (!header || !wordmark) {
        throw new Error("Missing site header or wordmark")
      }

      return {
        header: getComputedStyle(header).display,
        wordmark: getComputedStyle(wordmark).textDecorationLine
      }
    })

  const actual = await styles()
  const expected = { header: "flex", wordmark: "none" }

  if (before) {
    assert.deepEqual(actual, { header: "block", wordmark: "underline" })
    const classes = await page.locator(".ej-header").evaluate((node) => Array.from(node.classList))
    const candidates = []

    for (const file of assets.filter((name) => name.endsWith(".css") && name !== playback[0])) {
      const css = await readFile(resolve(directory, "_astro", file), "utf8")

      if (classes.some((name) => css.includes("." + name)) && /display:\s*flex/.test(css)) {
        candidates.push(file)
      }
    }

    const positiveAsset = candidates.find((file) => file.startsWith("TransactionFlow.")) ?? candidates[0]
    assert(positiveAsset)
    await page.addStyleTag({ url: "/_astro/" + positiveAsset })
    const positiveControl = await styles()
    assert.deepEqual(positiveControl, expected)

    return { sharedAsset, linked, actual, positiveAsset, positiveControl }
  }

  assert.deepEqual(actual, expected)

  const actualSharedRules = await page.evaluate((sharedHref) => {
    const sheet = Array.from(document.styleSheets).find((value) => value.href?.endsWith(sharedHref))

    if (!sheet) {
      throw new Error(`Missing stylesheet ${sharedHref}`)
    }

    const header = document.querySelector(".ej-header")
    const wordmark = document.querySelector(".ej-wordmark")

    if (!header || !wordmark) {
      throw new Error("Missing site header or wordmark")
    }

    const found: Array<{ role: string; selector: string; declaration: string }> = []

    const visit = (rules: CSSRuleList) => {
      for (const rule of Array.from(rules)) {
        if (rule instanceof CSSStyleRule) {
          if (header.matches(rule.selectorText) && rule.style.display === "flex") {
            found.push({ role: "header", selector: rule.selectorText, declaration: "display: flex" })
          }

          if (wordmark.matches(rule.selectorText) && rule.style.textDecorationLine === "none") {
            found.push({
              role: "wordmark",
              selector: rule.selectorText,
              declaration: "text-decoration-line: none"
            })
          }
        }

        if ("cssRules" in rule && rule.cssRules instanceof CSSRuleList) {
          visit(rule.cssRules)
        }
      }
    }

    visit(sheet.cssRules)

    return found
  }, href)

  assert(actualSharedRules.some((rule) => rule.role === "header"))
  assert(actualSharedRules.some((rule) => rule.role === "wordmark"))
  const link = page.locator(`link[rel="stylesheet"][href="${href}"]`)

  await link.evaluate((node: HTMLLinkElement) => {
    node.disabled = true
  })

  await expect(page.locator(".ej-header")).not.toHaveCSS("display", "flex")
  const disabled = await styles()
  assert.notEqual(disabled.header, "flex", "Actual linked extraction CSS must be necessary")
  await page.screenshot({ path: screenshot, fullPage: true })

  await link.evaluate((node: HTMLLinkElement) => {
    node.disabled = false
  })

  await expect(page.locator(".ej-header")).toHaveCSS("display", "flex")
  const restored = await styles()
  assert.deepEqual(restored, expected)

  return { sharedAsset, linked, actual, actualSharedRules, disabled, restored }
}
