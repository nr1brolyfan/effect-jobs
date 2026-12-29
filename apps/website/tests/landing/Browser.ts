import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { resolve } from "node:path"
import type { BrowserContext } from "@playwright/test"
import { loadSite } from "../../../playground-worker/src/assets/StaticAssets.ts"
import { launch, serve } from "../modernization/FixtureServer.ts"

export const site = resolve("apps/website/dist/site")

// These checks need the exact emitted _headers policy, including its script hashes.
const staticServer = async () => {
  const assets = loadSite(site)
  const headers = await readFile(resolve(site, "_headers"), "utf8")
  const policy = headers.match(/Content-Security-Policy: (.*)/)?.[1]
  assert(policy, "Missing production CSP")

  return serve((request, response) => {
    const path = new URL(request.url ?? "/", "http://localhost").pathname.replace(/\/$/, "") || "/"
    const asset = assets.get(path)

    if (!asset) {
      response.writeHead(404)
      response.end()

      return
    }

    response.writeHead(200, { "Content-Type": asset[1], "Content-Security-Policy": policy })
    response.end(asset[0])
  })
}

// The hosting build relies on native _redirects instead of HTML redirect pages.
const nativeServer = async (directory: string) => {
  const LocalAssets = await import("../../hosting/LocalAssets.ts")
  const worker = LocalAssets.start(directory)

  try {
    return { origin: (await worker.ready).origin, close: () => worker.dispose() }
  } catch (error) {
    await worker.dispose()
    throw error
  }
}

export const start = async (directory = site) => {
  const server = directory === site ? await staticServer() : await nativeServer(directory)

  const browser = await launch().catch(async (error: unknown) => {
    await server.close()
    throw error
  })

  return {
    browser,
    origin: server.origin,
    port: Number(new URL(server.origin).port),
    close: async () => {
      try {
        await browser.close()
      } finally {
        await server.close()
      }
    }
  }
}

export const initialStatus = (): { status: string; error?: string; serverStopped: boolean } => ({
  status: "FAILED",
  serverStopped: false
})

export interface Violation {
  directive: string
  blocked: string
}

declare global {
  interface Window {
    landingViolations: Violation[]
  }
}

export const observePolicy = (context: BrowserContext) =>
  context.addInitScript(() => {
    window.landingViolations = []

    document.addEventListener("securitypolicyviolation", (event) => {
      window.landingViolations.push({ directive: event.effectiveDirective, blocked: event.blockedURI })
    })
  })

export const geometry = (node: Element) => {
  const row = node.getBoundingClientRect()
  const flow = node.closest(".worker-flow")?.getBoundingClientRect()

  if (!flow) {
    throw new Error("Missing worker flow")
  }

  return { x: row.x - flow.x, y: row.y - flow.y, width: row.width, height: row.height }
}

export const sameGeometry = (left: ReturnType<typeof geometry>, right: ReturnType<typeof geometry>) => {
  for (const key of ["x", "y", "width", "height"] as const) {
    assert(Math.abs(left[key] - right[key]) < 0.5, JSON.stringify({ left, right }))
  }
}
