import { readFileSync } from "node:fs"
import { join } from "node:path"
import * as Array from "effect/Array"
import * as Console from "effect/Console"
import * as Effect from "effect/Effect"
import * as Record from "effect/Record"
import * as String from "effect/String"
import { assert } from "vitest"
import manifest from "../../../package.json" with { type: "json" }
import { qualify, root } from "../Examples.ts"

const readme = readFileSync(join(root, "README.md"), "utf8")
const files = new Map<string, string>()
const sections = String.split(readme, /^\*\*`(\w+\.ts)`\*\*/m)

Array.forEach(Array.chunksOf(Array.drop(sections, 1), 2), ([name, section]) => {
  assert.isDefined(name)
  assert(section !== undefined)
  const block = /^```ts\n([\s\S]*?)^```$/m.exec(section)
  assert(block, `Missing TypeScript for ${name}`)
  assert(!files.has(name), `Duplicate example: ${name}`)
  const code = block[1]
  assert(code !== undefined)
  assert.notMatch(code, /@ts-|effect-jobs\/src/)
  files.set(name, code)
})

assert.deepEqual(
  [...files.keys()],
  ["article.ts", "worker.ts", "demo.ts", "drafts.ts", "sqlite.ts", "postgres.ts", "object.ts", "review.ts"]
)

assert.strictEqual(Array.fromIterable(String.matchAll(readme, /^```/gm)).length, 2 * files.size)

Array.forEach(
  [manifest.version, ...Record.values(manifest.peerDependencies), manifest.devDependencies["drizzle-orm"]],
  (pin) => {
    assert(String.includes(readme, pin), `Missing dependency pin: ${pin}`)
  }
)

files.set("Checks.ts", readFileSync(join(import.meta.dirname, "Checks.ts.txt"), "utf8"))

// object.ts imports the Cloudflare provider, which expects ambient Worker bindings.
// oxlint-disable-next-line effect-jobs/no-run-effect -- Synchronous documentation CLI entry point.
Effect.runSync(
  Effect.gen(function* () {
    yield* qualify(files, { "demo.ts": "3", "sqlite.ts": "3", "Checks.ts": "ok" }, { skipLibCheck: true })
    yield* Console.log("README examples: strict types, memory, SQLite and workflow passed")
  })
)
