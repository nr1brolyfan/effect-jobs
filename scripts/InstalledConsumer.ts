import * as fs from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

// Keep optional peers in the checkout out of the consumer's module search path.
export const installedConsumer = (suite: "public" | "public-api" | "postgresql" | "creation-time") => {
  const root = resolve(import.meta.dirname, "../.toolchain/release")
  fs.mkdirSync(root, { recursive: true })
  const evidence = fs.mkdtempSync(join(root, `${suite}-`))
  const scratch = fs.mkdtempDisposableSync(join(tmpdir(), `effect-jobs-${suite}-`))

  return {
    directory: scratch.path,
    evidence,
    [Symbol.dispose]() {
      try {
        for (const name of fs.readdirSync(scratch.path)) {
          if (/\.(log|json|mts|ts|mjs)$/.test(name)) {
            fs.copyFileSync(join(scratch.path, name), join(evidence, name))
          }
        }
      } finally {
        scratch.remove()
      }
    }
  }
}
