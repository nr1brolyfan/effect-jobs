import { readFile, mkdtemp, writeFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { it } from "@effect/vitest"
import * as Array from "effect/Array"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as String from "effect/String"
import { assert, expect } from "vitest"
import { readOwnerPreservation } from "./Preservation.ts"

const readText = (path: string) => Effect.promise(() => readFile(path, "utf8"))

it.live("Definition modules stay in the API reference, separate from Getting Started", () =>
  Effect.gen(function* () {
    const sidebar = yield* readText("apps/website/src/components/docs/Sidebar.astro")

    expect(sidebar).toMatch(
      /href="\/docs"\s+aria-current=\{gettingStarted \? "page" : undefined\}\s*>\s*Getting Started\s*<\/a>/
    )

    const groups = yield* Schema.decodeEffect(
      Schema.fromJsonString(
        Schema.Array(
          Schema.Struct({
            href: Schema.String,
            modules: Schema.Array(Schema.Struct({ title: Schema.String }))
          })
        )
      )
    )(yield* readText("apps/website/src/content/docs/reference/module-navigation.json"))

    const definition = Array.findFirst(groups, (group) => group.href === "/docs/reference/definitions")
    assert(Option.isSome(definition))

    Array.forEach(["Job", "Jobs", "Run", "Policy", "Trigger", "Retry", "Payload"], (title) => {
      assert(
        Array.some(definition.value.modules, (module) => module.title === title),
        title
      )
    })

    assert(!String.includes(sidebar, "#1-place-an-order-without-waiting-for-email"))
    assert(!String.includes(sidebar, "Durable by design"))
    assert(!String.includes(sidebar, "Effect-native. PostgreSQL-backed."))
    assert(!String.includes(sidebar, "ej-nav-intro"))
    assert(!String.includes(sidebar, "ej-nav-footer"))
    const reference = yield* readText("apps/website/src/content/docs/reference/definitions.mdx")
    assert(String.includes(reference, "title: Definitions and production"))
  })
)

it.live("docs use a supported Github Dark theme without painting token spans", () =>
  Effect.gen(function* () {
    const config = yield* readText("apps/website/astro.config.ts")
    assert(String.includes(config, 'themes: ["github-dark"]'))
    assert(String.includes(config, 'codeFontSize: "14px"'))
    assert(String.includes(config, 'codeLineHeight: "1.7"'))
    const css = yield* readText("apps/website/src/styles/site/docs.css")
    assert(!String.includes(css, "Walkthrough.css"))
    assert(!/\.expressive-code[^{}]*\bspan\b/.test(css))
    assert(String.includes(css, "--sl-color-bg: #171719"))
    assert(String.includes(css, "--sl-color-accent: #b5a4d1"))
  })
)

it.live("explicit owner references fail actionably instead of becoming a skipped PASS", () =>
  Effect.gen(function* () {
    yield* Effect.acquireUseRelease(
      Effect.promise(() => mkdtemp(join(tmpdir(), "docs-preservation-input-"))),
      (directory) =>
        Effect.gen(function* () {
          const path = join(directory, "approved.json")

          const expectFailure = (message: RegExp) =>
            Effect.promise(() => expect(readOwnerPreservation(path)).rejects.toThrow(message))

          yield* expectFailure(/Requested owner preservation: cannot read reference manifest/)
          yield* Effect.promise(() => writeFile(path, "not JSON"))
          yield* expectFailure(/must be valid JSON/)

          const incomplete = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))({
            baseTree: String.repeat("0", 40),
            provenance: "Interface negative test, not owner approval",
            landingReadOnlyManifest: {}
          })

          yield* Effect.promise(() => writeFile(path, incomplete))
          yield* expectFailure(/original complete 21-file/)
        }),
      (directory) => Effect.promise(() => rm(directory, { recursive: true, force: true }))
    )
  })
)
