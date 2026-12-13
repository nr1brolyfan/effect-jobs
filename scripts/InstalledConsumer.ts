import * as fs from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

// Keep optional peers in the checkout out of the consumer's module search path.
export const installedConsumer = (
  suite:
    | "public"
    | "public-api"
    | "postgresql"
    | "creation-time"
    | "drizzle-indexes"
    | "drizzle-native"
    | "drizzle-rc6"
    | "api-docs"
    | "docs-reference"
    | "order-tutorial"
    | "readme"
    | "cloudflare"
    | "sqlite-atomicity"
    | "sqlite-flow",
  destination?: string
) => {
  const root = destination ?? resolve(import.meta.dirname, "../.toolchain/release")
  fs.mkdirSync(root, { recursive: true })
  const evidence = destination ?? fs.mkdtempSync(join(root, `${suite}-`))
  const scratch = fs.mkdtempDisposableSync(join(tmpdir(), `effect-jobs-${suite}-`))

  return {
    directory: scratch.path,
    evidence,
    [Symbol.dispose]() {
      try {
        for (const name of fs.readdirSync(scratch.path)) {
          if (/\.(log|json|mts|ts)$/.test(name)) {
            fs.copyFileSync(join(scratch.path, name), join(evidence, name))
          }
        }
      } finally {
        scratch.remove()
      }
    }
  }
}
