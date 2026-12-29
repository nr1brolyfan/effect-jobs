import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { extractRegion } from "../../src/components/docs/ExtractExample.ts"

const read = (file: string) => readFileSync(new URL(`../../${file}`, import.meta.url), "utf8")
const page = read("src/content/docs/concepts/api-design-decisions.mdx")

const examples = [...page.matchAll(/<CodeExample sourcePath="orders\/([^" ]+)" region="(\w+)"/g)].map(
  (match) => [match[1], match[2]]
)

assert.deepEqual(examples, [
  ["Contracts.ts", "contract"],
  ["First.ts", "request"]
])

const contract = extractRegion(read("examples/docs/orders/Contracts.ts"), "contract")
assert.match(contract, /Job.make\("Confirm"/)
assert.doesNotMatch(contract, /\.handle\(|\.submit\(/)
const request = extractRegion(read("examples/docs/orders/First.ts"), "request")
assert.match(request, /yield\* Confirm.submit[\s\S]*yield\* Jobs.drain[\s\S]*yield\* run.await/)
assert.doesNotMatch(request, /yield\s+\*|yield\*\s*\n/)
