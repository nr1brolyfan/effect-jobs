import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { readFile } from "node:fs/promises"
import { parse } from "@babel/parser"
import { test } from "vitest"
import * as content from "../../src/components/landing/Content.ts"
import { codeOperations } from "../../src/components/landing/PlaybackClock.ts"

test("published code and stage highlights match the checked landing example", async () => {
  const fixturePath = "apps/website/src/components/landing/LandingExample.ts"
  const sharedPath = "apps/website/src/components/landing/shared/jobs/orders.ts"
  const fixture = await readFile(fixturePath, "utf8")
  const sharedFixture = await readFile(sharedPath, "utf8")

  const tokens = (text: string) => {
    const { tokens } = parse(text, { sourceType: "module", plugins: ["typescript"], tokens: true })
    assert(tokens)

    return tokens.flatMap((token: unknown) => {
      assert(typeof token === "object" && token !== null && "type" in token)
      const { type } = token

      // Babel uses string types for comments.
      if (typeof type !== "string") {
        assert(typeof type === "object" && type !== null && "label" in type && typeof type.label === "string")

        if (type.label === "eof") {
          return []
        }
      }

      assert("start" in token && "end" in token)
      const { start, end } = token
      assert(typeof start === "number" && typeof end === "number")

      assert(
        Number.isInteger(start) && Number.isInteger(end) && start >= 0 && start <= end && end <= text.length
      )

      return [text.slice(start, end)]
    })
  }

  const region = (source: string, name: string) => {
    const excerpt = source.split(`// #region ${name}\n`)[1]?.split(`// #endregion ${name}`)[0]
    assert(excerpt, `Missing fixture region: ${name}`)

    return excerpt
  }

  assert.deepEqual(tokens(content.shared), tokens(region(sharedFixture, "shared")), "shared")

  // The worker snippet builds its layer with yield* in the surrounding Effect.gen.
  const generatorTokens = (body: string) => tokens(`function* example() {\n${body}\n}`)

  for (const name of ["transaction", "rollback", "handler", "execution"] as const) {
    assert.deepEqual(generatorTokens(content[name]), generatorTokens(region(fixture, name)), name)
  }

  // Setup excerpts pair a module import with a line from inside an Effect generator.
  const setupTokens = (text: string) => {
    const [importLine, ...body] = text.split("\n")
    assert(importLine, "Missing setup import")

    return tokens(`${importLine}\nfunction* setup() {\n${body.join("\n")}\n}`)
  }

  for (const name of ["apiSetup", "workerSetup"] as const) {
    const excerpt = region(fixture, "setupImport") + region(fixture, name)
    assert.deepEqual(setupTokens(content[name]), setupTokens(excerpt), name)
  }

  assert(content.shared.includes("export const Confirm = Job.make("))
  assert(content.shared.includes('queue: "orders"'))
  assert(content.transaction.includes("Confirm.submit"))
  assert(content.rollback.includes("return yield* new OrderRejected()"))
  assert(content.handler.includes("Confirm.handle((input) =>"))
  assert(content.execution.includes("Jobs.worker(handler"))
  assert(content.execution.includes("Layer.provide(Store)"))
  assert(content.execution.includes("Jobs.drain({ limit: 20 }"))

  const page = await readFile("apps/website/src/pages/index.astro", "utf8")
  assert(page.indexOf('id="transaction"') < page.indexOf('id="rows"'))
  assert(page.indexOf('id="rows"') < page.indexOf('id="handler"'))
  assert(!/durab/i.test(page), "No banned landing jargon")
  assert(!page.includes("<dl>"), "SQL evidence must use genuine table geometry")
  assert.equal((page.match(/<table>/g) ?? []).length, 2)
  assert.equal((page.match(/<ScenePlayback /g) ?? []).length, 1)
  assert(!page.includes("After COMMIT · orders queue"))
  assert(!page.includes('class="worker-runtime"'))
  assert(!page.includes('class="installed-handler"'))
  assert(page.includes('class="job-row received-job"'))
  assert(page.indexOf('id="handler"') < page.indexOf('id="shared"'))
  assert(page.includes("shared/jobs/orders.ts"))
  assert(!/\bconst (api|group|definitions)\b/.test(content.shared))

  for (const operation of codeOperations) {
    const code = {
      ".commit-code": content.transaction,
      ".rollback-code": content.rollback,
      ".worker-code": content.execution,
      ".registration-code": content.handler
    }[operation.selector]

    assert(code, operation.selector)
    const lines = code.split("\n")
    assert(operation.first >= 1 && operation.last <= lines.length)
    assert(operation.last >= operation.first)
    const first = lines[operation.first - 1]

    const expected =
      operation.kind === "transaction"
        ? [/Jobs\.transaction/, /db\.insert/, /Confirm\.submit/, /\}\)|OrderRejected/][operation.phase]
        : [/Jobs\.drain/, undefined, undefined, /Effect\.gen/, /emails\.send/][operation.phase]

    assert(first && expected, operation.label)
    assert.match(first, expected, operation.label)
  }

  if (!process.env["VITEST"]) {
    console.log(
      JSON.stringify(
        {
          status: "PASS",
          verification:
            "Displayed TypeScript matches the typechecked landing sources token-for-token; chronological page and table structure",
          fixturePath,
          fixtureSha256: createHash("sha256").update(fixture).digest("hex"),
          sharedPath,
          sharedSha256: createHash("sha256").update(sharedFixture).digest("hex")
        },
        null,
        2
      )
    )
  }
})
