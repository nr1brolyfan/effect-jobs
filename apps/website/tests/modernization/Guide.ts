import assert from "node:assert/strict"
import { resolve } from "node:path"
import { createAssets } from "../../../playground-worker/src/assets/StaticAssets.ts"
import { serve } from "./FixtureServer.ts"

export const guideAssets = () => {
  const fetch = createAssets({
    siteDirectory: resolve(import.meta.dirname, "../../dist/site"),
    dashboard: {}
  })

  const alias = fetch(new Request("http://localhost/docs/jobs"))
  assert.equal(alias.status, 200, "Build the canonical website before guide consumers")

  return fetch
}

export const serveGuide = () => {
  const assets = guideAssets()

  return serve(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://localhost")
    const asset = assets(new Request(url, { method: request.method ?? "GET" }))
    const body = Buffer.from(await asset.arrayBuffer())
    asset.headers.forEach((value, name) => response.setHeader(name, value))
    response.writeHead(asset.status)
    response.end(body)
  })
}
