import { createHash } from "node:crypto"
import { readFile } from "node:fs/promises"
import { parse } from "@babel/parser"
import { it } from "@effect/vitest"
import * as Array from "effect/Array"
import * as Boolean from "effect/Boolean"
import * as Config from "effect/Config"
import * as Console from "effect/Console"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as String from "effect/String"
import { assert, expect } from "vitest"
import * as content from "../../src/components/landing/Content.ts"
import { codeOperations } from "../../src/components/landing/PlaybackClock.ts"

it.live("published code and stage highlights match the checked landing example", () =>
  Effect.gen(function* () {
    const fixturePath = "apps/website/src/components/landing/LandingExample.ts"
    const sharedPath = "apps/website/src/components/landing/shared/jobs/orders.ts"
    const fixture = yield* Effect.promise(() => readFile(fixturePath, "utf8"))
    const sharedFixture = yield* Effect.promise(() => readFile(sharedPath, "utf8"))

    const tokens = (text: string) => {
      const { tokens } = parse(text, { sourceType: "module", plugins: ["typescript"], tokens: true })
      assert(tokens)

      return Array.flatMap(tokens, (token: unknown) => {
        assert(typeof token === "object" && token !== null && "type" in token)
        const { type } = token

        // Babel uses string types for comments.
        assert(
          typeof type === "string" ||
            (typeof type === "object" && type !== null && "label" in type && typeof type.label === "string")
        )

        return Boolean.match(typeof type !== "string" && type.label === "eof", {
          onTrue: () => [],
          onFalse: () => {
            assert("start" in token && "end" in token)
            const { start, end } = token
            assert(typeof start === "number" && typeof end === "number")

            assert(
              Number.isInteger(start) &&
                Number.isInteger(end) &&
                start >= 0 &&
                start <= end &&
                end <= text.length
            )

            return [String.slice(text, start, end)]
          }
        })
      })
    }

    const region = (source: string, name: string) => {
      const excerpt = String.split(
        String.split(source, `// #region ${name}\n`)[1] ?? "",
        `// #endregion ${name}`
      )[0]

      assert(excerpt, `Missing fixture region: ${name}`)

      return excerpt
    }

    expect(tokens(content.shared), "shared").toStrictEqual(tokens(region(sharedFixture, "shared")))

    // The worker snippet builds its layer with yield* in the surrounding Effect.gen.
    const generatorTokens = (body: string) => tokens(`function* example() {\n${body}\n}`)

    Array.forEach(["transaction", "rollback", "handler", "execution"] as const, (name) => {
      expect(generatorTokens(content[name]), name).toStrictEqual(generatorTokens(region(fixture, name)))
    })

    // Setup excerpts pair a module import with a line from inside an Effect generator.
    const setupTokens = (text: string) => {
      const [importLine, ...body] = String.split(text, "\n")
      assert(importLine, "Missing setup import")

      return tokens(`${importLine}\nfunction* setup() {\n${Array.join(body, "\n")}\n}`)
    }

    Array.forEach(["apiSetup", "workerSetup"] as const, (name) => {
      const excerpt = region(fixture, "setupImport") + region(fixture, name)
      expect(setupTokens(content[name]), name).toStrictEqual(setupTokens(excerpt))
    })

    expect(content.shared).toContain("export const Confirm = Job.make(")
    expect(content.shared).toContain('queue: "orders"')
    expect(content.transaction).toContain("Confirm.submit")
    expect(content.rollback).toContain("return yield* new OrderRejected()")
    expect(content.handler).toContain("Confirm.handle((input) =>")
    expect(content.execution).toContain("Jobs.worker(handler")
    expect(content.execution).toContain("Layer.provide(Store)")
    expect(content.execution).toContain("Jobs.drain({ limit: 20 }")

    const page = yield* Effect.promise(() => readFile("apps/website/src/pages/index.astro", "utf8"))

    const position = (marker: string) => {
      const index = String.indexOf(page, marker)
      assert(Option.isSome(index), `Missing marker: ${marker}`)

      return index.value
    }

    assert(position('id="transaction"') < position('id="rows"'))
    assert(position('id="rows"') < position('id="handler"'))
    assert(!/durab/i.test(page), "No banned landing jargon")
    expect(page, "SQL evidence must use genuine table geometry").not.toContain("<dl>")
    expect(Array.fromIterable(String.matchAll(page, /<table>/g))).toHaveLength(2)
    expect(Array.fromIterable(String.matchAll(page, /<ScenePlayback /g))).toHaveLength(1)
    expect(page).not.toContain("After COMMIT · orders queue")
    expect(page).not.toContain('class="worker-runtime"')
    expect(page).not.toContain('class="installed-handler"')
    expect(page).toContain('class="job-row received-job"')
    assert(position('id="handler"') < position('id="shared"'))
    expect(page).toContain("shared/jobs/orders.ts")
    assert(!/\bconst (api|group|definitions)\b/.test(content.shared))

    Array.forEach(codeOperations, (operation) => {
      const code = {
        ".commit-code": content.transaction,
        ".rollback-code": content.rollback,
        ".worker-code": content.execution,
        ".registration-code": content.handler
      }[operation.selector]

      assert(code, operation.selector)
      const lines = String.split(code, "\n")
      assert(operation.first >= 1 && operation.last <= lines.length)
      assert(operation.last >= operation.first)
      const first = lines[operation.first - 1]

      const expected = {
        transaction: [/Jobs\.transaction/, /db\.insert/, /Confirm\.submit/, /\}\)|OrderRejected/],
        worker: [/Jobs\.drain/, undefined, undefined, /Effect\.gen/, /emails\.send/]
      }[operation.kind][operation.phase]

      assert(first && expected, operation.label)
      assert.match(first, expected, operation.label)
    })

    const vitest = yield* Config.String("VITEST").pipe(Config.withDefault(""))

    yield* Effect.when(
      Effect.gen(function* () {
        const report = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown, { space: 2 }))({
          status: "PASS",
          verification:
            "Displayed TypeScript matches the typechecked landing sources token-for-token; chronological page and table structure",
          fixturePath,
          fixtureSha256: createHash("sha256").update(fixture).digest("hex"),
          sharedPath,
          sharedSha256: createHash("sha256").update(sharedFixture).digest("hex")
        })

        yield* Console.log(report)
      }),
      Effect.succeed(!vitest)
    )
  })
)
