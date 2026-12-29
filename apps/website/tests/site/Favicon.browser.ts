import assert from "node:assert/strict"
import { mkdir, writeFile } from "node:fs/promises"
import { resolve } from "node:path"
import { expect, type Browser } from "@playwright/test"
import { launch } from "../modernization/FixtureServer.ts"
import { serveGuide } from "../modernization/Guide.ts"

const evidence = resolve("apps/website/dist/evidence/website-favicon/browser")
await mkdir(evidence, { recursive: true })

const dimensionsByName = {
  "favicon.svg": [34],
  "favicon.ico": [16, 32, 48],
  "apple-touch-icon.png": [180]
}

const routes: Array<{ route: string; svg: boolean; ico: boolean; apple: boolean }> = []

const images: Array<{
  name: string
  width: number
  height: number
  transparent: number
  minimumAlpha: number
}> = []

const errors: string[] = []
const results = { status: "INCOMPLETE", routes, images, errors, serverStopped: false }
const server = await serveGuide()
const origin = server.origin
let browser: Browser | undefined

try {
  browser = await launch()

  const page = await browser.newPage({
    viewport: { width: 1200, height: 800 },
    reducedMotion: "reduce"
  })

  page.on("pageerror", (error) => results.errors.push(error.message))

  for (const route of ["/", "/docs", "/docs/start/tutorial"]) {
    await page.goto(origin + route)

    if (route === "/docs/start/tutorial") {
      await page.waitForURL(/\/docs\/?$/, { waitUntil: "domcontentloaded" })
    }

    await expect(page.locator('link[rel~="icon"][href="/favicon.svg"]')).toHaveCount(1)
    await expect(page.locator('link[rel~="icon"][href="/favicon.ico"]')).toHaveCount(1)
    await expect(page.locator('link[rel="apple-touch-icon"][href="/apple-touch-icon.png"]')).toHaveCount(1)
    results.routes.push({ route, svg: true, ico: true, apple: true })
  }

  for (const [name, dimensions] of Object.entries(dimensionsByName)) {
    const result = await page.evaluate(
      async (input) => {
        const image = new Image()
        image.src = input.url
        await image.decode()
        const canvas = document.createElement("canvas")
        canvas.width = image.naturalWidth
        canvas.height = image.naturalHeight
        const context = canvas.getContext("2d")

        if (!context) {
          throw new Error("Missing 2D context for icon inspection")
        }

        context.drawImage(image, 0, 0)
        const rgba = context.getImageData(0, 0, canvas.width, canvas.height).data
        let transparent = 0
        let minimumAlpha = 255

        for (let i = 3; i < rgba.length; i += 4) {
          const alpha = rgba[i]

          if (alpha === undefined) {
            throw new Error("Missing icon pixel alpha")
          }

          if (alpha === 0) {
            transparent++
          }

          minimumAlpha = Math.min(minimumAlpha, alpha)
        }

        return {
          name: input.name,
          width: canvas.width,
          height: canvas.height,
          transparent,
          minimumAlpha
        }
      },
      { name, url: origin + "/" + name }
    )

    assert(dimensions.includes(result.width))
    assert.equal(result.width, result.height)

    if (name === "apple-touch-icon.png") {
      assert.equal(result.minimumAlpha, 255)
    } else {
      assert(result.transparent > 0, "Transparent rounded corners")
    }

    results.images.push(result)
  }

  await page.goto(origin + "/docs")
  await page.evaluate(() => document.fonts.ready)
  await page.locator(".ej-mark").screenshot({ path: resolve(evidence, "header-badge.png") })

  await page.evaluate(() => {
    const preview = document.createElement("div")

    preview.style.cssText =
      "position:fixed;inset:0;background:#171719;display:flex;align-items:center;justify-content:center;gap:32px;z-index:9999"

    for (const name of ["favicon.svg", "favicon.ico", "apple-touch-icon.png"]) {
      const image = document.createElement("img")
      image.src = "/" + name
      image.alt = name
      image.style.cssText = "width:128px;height:128px;object-fit:contain"
      preview.append(image)
    }

    document.body.append(preview)
  })

  await page.locator('img[alt="favicon.svg"]').evaluate((image: HTMLImageElement) => image.decode())
  await page.screenshot({ path: resolve(evidence, "icon-formats.png") })
  assert.deepEqual(results.errors, [])
  results.status = "PASS"
} finally {
  try {
    await browser?.close()
  } finally {
    await server.close()
    results.serverStopped = true
    await writeFile(resolve(evidence, "results.json"), JSON.stringify(results, null, 2) + "\n")
    console.log(JSON.stringify(results))
  }
}
