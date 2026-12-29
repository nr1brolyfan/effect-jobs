import assert from "node:assert/strict"
import { guideAssets } from "../modernization/Guide.ts"

const serve = guideAssets()
const request = (path: string, method = "GET") => serve(new Request(`http://localhost${path}`, { method }))

for (const [path, title] of [
  ["/docs", "Getting Started"],
  ["/docs/operations/production-checklist", "Production checklist"],
  ["/docs/execution/workflow", "Workflow"]
] as const) {
  const page = request(path)
  assert.equal(page.status, 200)
  assert((await page.text()).includes(title), path)
  assert.equal(await request(path, "HEAD").text(), "")
  assert.equal(request(path, "POST").status, 405)
}

for (const path of [
  "/jobs",
  "/jobs/private",
  "/api/jobs",
  "/api/demo/operator",
  "/api/demo/unknown",
  "/.env",
  "/docs-reference/snippets.json"
]) {
  assert.equal(request(path).status, 404, path)
}

assert.equal(request("/api/demo/jobs", "POST").status, 405)
