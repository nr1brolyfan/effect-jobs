import { globSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import * as Array from "effect/Array"
import * as Boolean from "effect/Boolean"
import * as String from "effect/String"
import { assert } from "vitest"
import { parseImports } from "./release-imports.ts"

// rewriteRelativeImportExtensions only covers JS emit. Use the same module
// paths in declarations, preserving offsets for declaration maps.
export const rewriteDeclarations = (directory: string) => {
  const sources = Array.map(globSync("**/*.d.ts", { cwd: directory }), (filename) => ({
    filename,
    source: readFileSync(join(directory, filename), "utf8")
  }))

  const changed = new Map<string, string>()

  parseImports(sources, undefined, undefined, ({ filename, source }, path, end) => {
    Boolean.match(/^\.\.?\//.test(path) && String.endsWith(path, ".ts"), {
      onFalse: () => undefined,
      onTrue: () => {
        const text = changed.get(filename) ?? source
        assert.strictEqual(String.slice(text, end - 4, end - 1), ".ts")
        changed.set(filename, String.slice(text, 0, end - 4) + ".js" + String.slice(text, end - 1))
      }
    })
  })

  Array.forEach([...changed], ([file, text]) => writeFileSync(join(directory, file), text))
}

Boolean.match(import.meta.main, {
  onTrue: () => rewriteDeclarations(process.argv[2] ?? "dist"),
  onFalse: () => undefined
})
