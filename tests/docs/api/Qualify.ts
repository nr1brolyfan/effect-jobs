import * as fs from "node:fs"
import { join } from "node:path"
import * as Array from "effect/Array"
import * as Boolean from "effect/Boolean"
import * as Console from "effect/Console"
import * as Effect from "effect/Effect"
import * as Record from "effect/Record"
import * as String from "effect/String"
import { assert } from "vitest"
import { qualify, root } from "../Examples.ts"

const source = join(root, "src")

const blocks = (path: string) => {
  const contents = fs.readFileSync(join(source, path), "utf8")
  const examples = Array.fromIterable(String.matchAll(contents, /@example\b/g)).length
  const comments = String.matchAll(contents, /\/\*\*([\s\S]*?)\*\//g)

  const snippets = Array.flatMap(Array.fromIterable(comments), (comment) => {
    assert(comment[1] !== undefined)
    const doc = String.replace(comment[1], /^[ \t]*\* ?/gm, "")
    const matches = String.matchAll(doc, /^```(?:ts|typescript)\n([\s\S]*?)^```$/gm)

    return Array.map(Array.fromIterable(matches), (block) => {
      const code = block[1]
      assert(code !== undefined)
      assert.notMatch(code, /@ts-|effect-jobs\/src/)

      return code
    })
  })

  assert.strictEqual(snippets.length, examples, `${path}: expected one TypeScript block per @example`)

  return Array.map(snippets, (code, index) => ({ code, payload: path === "JobPayload.ts" && index === 0 }))
}

const paths = fs.readdirSync(source, { recursive: true, encoding: "utf8" })
const snippets = Array.flatMap(Array.filter(paths, String.endsWith(".ts")), blocks)

const entries = Array.map(
  snippets,
  ({ code, payload }, index) =>
    [
      Boolean.match(payload, { onTrue: () => "Payload.ts", onFalse: () => `Example${index}.ts` }),
      code
    ] as const
)

const files = new Map(entries)
const programs = Record.fromEntries(Array.map(entries, ([name]) => [name, ""] as const))
const payload = files.get("Payload.ts")
assert(payload, "Missing Payload.protected example")
files.set("Payload.ts", `${payload}\nexport { protectedValue }\n`)
files.set("Checks.ts", fs.readFileSync(join(import.meta.dirname, "Checks.ts.txt"), "utf8"))

// oxlint-disable-next-line effect-jobs/no-run-effect -- Synchronous documentation CLI entry point.
Effect.runSync(
  Effect.gen(function* () {
    yield* qualify(files, { ...programs, "Checks.ts": "ok" })

    yield* Console.log(
      `API examples: ${Record.keys(programs).length} checked; protected input comparisons passed`
    )
  })
)
