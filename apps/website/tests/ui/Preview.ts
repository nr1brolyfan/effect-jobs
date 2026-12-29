import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { resolve } from "node:path"
import { createInterface } from "node:readline"
import { chromium, type Page } from "@playwright/test"

// Each qualification owns a fresh loopback port, Bun process and browser.
export const withPreview = async (test: (page: Page, origin: string) => Promise<void>) => {
  const child = spawn(
    "bun",
    [
      "--no-env-file",
      resolve(import.meta.dirname, "../../../playground-worker/hosting/Main.ts"),
      "--disposable"
    ],
    {
      stdio: ["ignore", "pipe", "inherit"],
      env: { PATH: process.env["PATH"], TMPDIR: process.env["TMPDIR"] }
    }
  )

  const closed = once(child, "close")
  const lines = createInterface({ input: child.stdout })
  const timeout = setTimeout(() => child.kill(), 30_000)

  try {
    let origin: string | undefined

    for await (const line of lines) {
      origin = line.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0]

      if (origin) {
        break
      }
    }

    assert.ok(origin, "Local preview failed to start")
    const browser = await chromium.launch()

    try {
      const page = await browser.newPage()
      const errors: string[] = []
      page.setDefaultTimeout(7500)
      page.on("pageerror", (error) => errors.push(error.message))
      await test(page, origin)
      assert.deepEqual(errors, [])
    } finally {
      await browser.close()
    }
  } finally {
    clearTimeout(timeout)
    child.kill()
    await closed
  }
}
