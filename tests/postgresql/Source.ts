import { registerHooks } from "node:module"

// Node strips TypeScript in the standalone processes. Resolve only our local source imports.
const roots = ["../../src/", "../"].map((path) => new URL(path, import.meta.url).href)

registerHooks({
  resolve(specifier, context, next) {
    if (
      specifier.startsWith(".") &&
      specifier.endsWith(".js") &&
      roots.some((root) => context.parentURL?.startsWith(root))
    ) {
      return next(`${specifier.slice(0, -3)}.ts`, context)
    }

    return next(specifier, context)
  }
})
