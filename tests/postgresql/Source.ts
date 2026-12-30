import { registerHooks } from "node:module"
import * as Array from "effect/Array"
import * as Boolean from "effect/Boolean"
import * as String from "effect/String"

// Node strips TypeScript in the standalone processes. Resolve only our local source imports.
const roots = Array.map(["../../src/", "../"], (path) => new URL(path, import.meta.url).href)

registerHooks({
  resolve(specifier, context, next) {
    return Boolean.match(
      String.startsWith(specifier, ".") &&
        String.endsWith(specifier, ".js") &&
        Array.some(roots, (root) => String.startsWith(context.parentURL ?? "", root)),
      {
        onTrue: () => next(`${String.slice(specifier, 0, -3)}.ts`, context),
        onFalse: () => next(specifier, context)
      }
    )
  }
})
