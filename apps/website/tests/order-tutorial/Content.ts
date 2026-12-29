import assert from "node:assert/strict"
import { readFileSync, readdirSync } from "node:fs"
import { resolve } from "node:path"
import { checkSnippets } from "../docs-reference/Snippets.ts"

checkSnippets()
const site = resolve(import.meta.dirname, "../../dist/site")
const pages = new Map<string, string>()

for (const file of readdirSync(site, { recursive: true, encoding: "utf8" })) {
  if (file.endsWith("index.html")) {
    pages.set("/" + file.slice(0, -11), readFileSync(resolve(site, file), "utf8"))
  }
}

const guide = pages.get("/docs")
assert(guide, "Missing /docs")
assert.match(guide, /Getting Started/)

for (const id of ["overview", "install", "your-first-job"]) {
  assert(guide.includes(`id="${id}"`))
}

for (const [route, html] of pages) {
  for (const match of html.matchAll(/<a\b[^>]*\bhref="(\/docs[^"?]*|#[^"]+)"/g)) {
    assert(match[1], `${route}: missing link target`)
    const url = new URL(match[1], `https://effect-jobs.dev${route}`)
    const target = pages.get(url.pathname.replace(/\/$/, "") || "/")
    assert(target, `${route}: missing ${url.pathname}`)

    if (url.hash) {
      assert(
        target.includes(`id="${decodeURIComponent(url.hash.slice(1))}"`),
        `${route}: missing ${match[1]}`
      )
    }
  }
}

console.log(`Checked links and anchors across ${pages.size} built routes`)
