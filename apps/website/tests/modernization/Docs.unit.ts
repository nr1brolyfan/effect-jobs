import { expect, test } from "vitest"
import { checkSnippets } from "../docs-reference/Snippets.ts"

test("all reference snippets resolve canonical sources; malformed regions fail closed", () => {
  expect(checkSnippets).not.toThrow()
})
