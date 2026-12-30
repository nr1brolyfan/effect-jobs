import { readFileSync, readdirSync } from "node:fs"
import { resolve } from "node:path"
import { NodeRuntime } from "@effect/platform-node"
import * as Array from "effect/Array"
import * as Console from "effect/Console"
import * as Effect from "effect/Effect"
import * as String from "effect/String"
import { assert } from "vitest"
import { checkSnippets } from "../docs-reference/Snippets.ts"

NodeRuntime.runMain(
  Effect.gen(function* () {
    checkSnippets()
    const site = resolve(import.meta.dirname, "../../dist/site")
    const files = readdirSync(site, { recursive: true, encoding: "utf8" })

    const pages = new Map(
      Array.map(
        Array.filter(files, String.endsWith("index.html")),
        (file) => ["/" + String.slice(file, 0, -11), readFileSync(resolve(site, file), "utf8")] as const
      )
    )

    const guide = pages.get("/docs")
    assert(guide, "Missing /docs")
    assert.match(guide, /Getting Started/)

    Array.forEach(["overview", "install", "your-first-job"], (id) => {
      assert(String.includes(guide, `id="${id}"`))
    })

    Array.forEach(Array.fromIterable(pages), ([route, html]) => {
      const links = String.matchAll(html, /<a\b[^>]*\bhref="(\/docs[^"?]*|#[^"]+)"/g)

      Array.forEach(Array.fromIterable(links), (match) => {
        assert(match[1], `${route}: missing link target`)
        const url = new URL(match[1], `https://effect-jobs.dev${route}`)
        const target = pages.get(String.replace(url.pathname, /\/$/, "") || "/")
        assert(target, `${route}: missing ${url.pathname}`)

        assert(
          !url.hash || String.includes(target, `id="${decodeURIComponent(String.slice(url.hash, 1))}"`),
          `${route}: missing ${match[1]}`
        )
      })
    })

    yield* Console.log(`Checked links and anchors across ${pages.size} built routes`)
  })
)
