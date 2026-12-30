import { readFile, mkdtemp, writeFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as Schema from "effect/Schema"
import { assert, expect, test } from "vitest"
import { readOwnerPreservation } from "./Preservation.ts"

test("Definition modules stay in the API reference, separate from Getting Started", async () => {
  const sidebar = await readFile("apps/website/src/components/docs/Sidebar.astro", "utf8")

  expect(sidebar).toMatch(
    /href="\/docs"\s+aria-current=\{gettingStarted \? "page" : undefined\}\s*>\s*Getting Started\s*<\/a>/
  )

  const groups = Schema.decodeSync(
    Schema.fromJsonString(
      Schema.Array(
        Schema.Struct({
          href: Schema.String,
          modules: Schema.Array(Schema.Struct({ title: Schema.String }))
        })
      )
    )
  )(await readFile("apps/website/src/content/docs/reference/module-navigation.json", "utf8"))

  const definition = groups.find((group) => group.href === "/docs/reference/definitions")
  assert(definition)

  for (const title of ["Job", "Jobs", "Run", "Policy", "Trigger", "Retry", "Payload"]) {
    assert(
      definition.modules.some((module) => module.title === title),
      title
    )
  }

  assert(!sidebar.includes("#1-place-an-order-without-waiting-for-email"))
  assert(!sidebar.includes("Durable by design"))
  assert(!sidebar.includes("Effect-native. PostgreSQL-backed."))
  assert(!sidebar.includes("ej-nav-intro"))
  assert(!sidebar.includes("ej-nav-footer"))
  const reference = await readFile("apps/website/src/content/docs/reference/definitions.mdx", "utf8")
  assert(reference.includes("title: Definitions and production"))
})

test("docs use a supported Github Dark theme without painting token spans", async () => {
  const config = await readFile("apps/website/astro.config.ts", "utf8")
  assert(config.includes('themes: ["github-dark"]'))
  assert(config.includes('codeFontSize: "14px"'))
  assert(config.includes('codeLineHeight: "1.7"'))
  const css = await readFile("apps/website/src/styles/site/docs.css", "utf8")
  assert(!css.includes("Walkthrough.css"))
  assert(!/\.expressive-code[^{}]*\bspan\b/.test(css))
  assert(css.includes("--sl-color-bg: #171719"))
  assert(css.includes("--sl-color-accent: #b5a4d1"))
})

test("explicit owner references fail actionably instead of becoming a skipped PASS", async () => {
  const directory = await mkdtemp(join(tmpdir(), "docs-preservation-input-"))

  try {
    const path = join(directory, "approved.json")

    await expect(readOwnerPreservation(path)).rejects.toThrow(
      /Requested owner preservation: cannot read reference manifest/
    )

    await writeFile(path, "not JSON")
    await expect(readOwnerPreservation(path)).rejects.toThrow(/must be valid JSON/)

    await writeFile(
      path,
      JSON.stringify({
        baseTree: "0".repeat(40),
        provenance: "Interface negative test, not owner approval",
        landingReadOnlyManifest: {}
      })
    )

    await expect(readOwnerPreservation(path)).rejects.toThrow(/original complete 21-file/)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
