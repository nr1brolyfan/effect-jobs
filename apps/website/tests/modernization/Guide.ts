import assert from "node:assert/strict"
import { resolve } from "node:path"
import { createAssets } from "../../../playground-worker/src/assets/StaticAssets.ts"

export const guideAssets = () => {
  const fetch = createAssets({
    siteDirectory: resolve("apps/website/dist/site"),
    dashboard: {}
  })

  const alias = fetch(new Request("http://localhost/docs/jobs"))
  assert.equal(alias.status, 200, "Build the canonical website before guide consumers")

  return fetch
}
