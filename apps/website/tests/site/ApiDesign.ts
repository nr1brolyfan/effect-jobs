import { readFileSync } from "node:fs"
import { NodeRuntime } from "@effect/platform-node"
import * as Array from "effect/Array"
import * as Effect from "effect/Effect"
import * as String from "effect/String"
import { assert } from "vitest"
import { extractRegion } from "../../src/components/docs/ExtractExample.ts"

const read = (file: string) => readFileSync(new URL(`../../${file}`, import.meta.url), "utf8")

NodeRuntime.runMain(
  Effect.sync(() => {
    const page = read("src/content/docs/concepts/api-design-decisions.mdx")

    const examples = Array.map(
      [...String.matchAll(page, /<CodeExample sourcePath="orders\/([^" ]+)" region="(\w+)"/g)],
      (match) => [match[1], match[2]]
    )

    assert.deepEqual(examples, [
      ["Contracts.ts", "contract"],
      ["First.ts", "request"]
    ])

    const contract = extractRegion(read("examples/docs/orders/Contracts.ts"), "contract")
    assert.match(contract, /Job.make\("Confirm"/)
    assert.notMatch(contract, /\.handle\(|\.submit\(/)
    const request = extractRegion(read("examples/docs/orders/First.ts"), "request")
    assert.match(request, /yield\* Confirm.submit[\s\S]*yield\* Jobs.drain[\s\S]*yield\* run.await/)
    assert.notMatch(request, /yield\s+\*|yield\*\s*\n/)
  })
)
