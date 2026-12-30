import * as fs from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import * as Array from "effect/Array"
import * as Effect from "effect/Effect"

// Keep optional peers in the checkout out of the consumer's module search path.
export const installedConsumer = (
  suite: "public" | "public-api" | "postgresql" | "creation-time" | "sqlite"
) => {
  const root = resolve(import.meta.dirname, "../.toolchain/release")
  fs.mkdirSync(root, { recursive: true })
  const evidence = fs.mkdtempSync(join(root, `${suite}-`))
  const scratch = fs.mkdtempDisposableSync(join(tmpdir(), `effect-jobs-${suite}-`))

  const dispose = () => {
    using cleanup = scratch

    const files = Array.filter(fs.readdirSync(cleanup.path), (name) =>
      /\.(log|json|mts|ts|mjs|lock)$/.test(name)
    )

    Array.forEach(files, (name) => fs.copyFileSync(join(cleanup.path, name), join(evidence, name)))
  }

  return { directory: scratch.path, evidence, [Symbol.dispose]: dispose }
}

export const scopedConsumer = (suite: Parameters<typeof installedConsumer>[0]) =>
  Effect.acquireRelease(
    Effect.sync(() => installedConsumer(suite)),
    (fixture) => Effect.sync(() => fixture[Symbol.dispose]())
  )
