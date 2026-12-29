import assert from "node:assert/strict"
import * as fs from "node:fs"
import { join } from "node:path"
import { qualify, root } from "../Examples.ts"

const source = join(root, "src")
const files = new Map<string, string>()
const programs: Record<string, string> = {}

for (const path of fs.readdirSync(source, { recursive: true, encoding: "utf8" })) {
  if (!path.endsWith(".ts")) {
    continue
  }

  const contents = fs.readFileSync(join(source, path), "utf8")
  const examples = contents.match(/@example\b/g)?.length ?? 0
  let count = 0

  for (const comment of contents.matchAll(/\/\*\*([\s\S]*?)\*\//g)) {
    assert(comment[1] !== undefined)
    const doc = comment[1].replace(/^[ \t]*\* ?/gm, "")

    for (const block of doc.matchAll(/^```(?:ts|typescript)\n([\s\S]*?)^```$/gm)) {
      count++
      const name = path === "JobPayload.ts" && count === 1 ? "Payload.ts" : `Example${files.size}.ts`
      const code = block[1]
      assert(code !== undefined)
      assert.doesNotMatch(code, /@ts-|effect-jobs\/src/)
      files.set(name, code)
      programs[name] = ""
    }
  }

  assert.equal(count, examples, `${path}: expected one TypeScript block per @example`)
}

const payload = files.get("Payload.ts")
assert(payload, "Missing Payload.protected example")
files.set("Payload.ts", `${payload}\nexport { protectedValue }\n`)
files.set("Checks.ts", fs.readFileSync(join(import.meta.dirname, "Checks.ts.txt"), "utf8"))
qualify(files, { ...programs, "Checks.ts": "ok" })
console.log(`API examples: ${Object.keys(programs).length} checked; protected input comparisons passed`)
