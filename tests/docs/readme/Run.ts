import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import manifest from "../../../package.json" with { type: "json" }
import { qualify, root } from "../Examples.ts"

const readme = readFileSync(join(root, "README.md"), "utf8")
const files = new Map<string, string>()
const sections = readme.split(/^\*\*`(\w+\.ts)`\*\*/m)

for (let index = 1; index < sections.length; index += 2) {
  const name = sections[index]!
  const block = /^```ts\n([\s\S]*?)^```$/m.exec(sections[index + 1]!)
  assert(block, `Missing TypeScript for ${name}`)
  assert(!files.has(name), `Duplicate example: ${name}`)
  assert.doesNotMatch(block[1]!, /@ts-|effect-jobs\/src/)
  files.set(name, block[1]!)
}

assert.deepEqual(
  [...files.keys()],
  ["article.ts", "worker.ts", "demo.ts", "drafts.ts", "sqlite.ts", "postgres.ts", "object.ts", "review.ts"]
)

assert.equal(readme.match(/^```/gm)?.length, 2 * files.size)

for (const pin of [
  manifest.version,
  ...Object.values(manifest.peerDependencies),
  manifest.devDependencies["drizzle-orm"]
]) {
  assert(readme.includes(pin), `Missing dependency pin: ${pin}`)
}

files.set("Checks.ts", readFileSync(join(import.meta.dirname, "Checks.ts.txt"), "utf8"))
// object.ts imports the Cloudflare provider, which expects ambient Worker bindings.
qualify(files, { "demo.ts": "3", "sqlite.ts": "3", "Checks.ts": "ok" }, { skipLibCheck: true })
console.log("README examples: strict types, memory, SQLite and workflow passed")
