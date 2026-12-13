import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import * as fs from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { build } from "esbuild"

const root = resolve(import.meta.dirname, "../../../..")
const commit = "358299e638c01c73bde356acbff3c134f5ceaef2"
type Entry = "DemoCounterProbe" | "ActionableProbe"

// v4/v5 predate repair tables and jobs.created_at. Build the original
// library, contracts and event together, on their own Effect.
const historical = (cwd: string) => {
  const tree = execFileSync(
    "git",
    [
      "archive",
      commit,
      "src",
      "apps",
      "packages/playground-contracts",
      "package.json",
      "bun.lock",
      "tsconfig.json",
      "tsconfig.build.json",
      "tsconfig.playground.json",
      "README.md",
      "LICENSE"
    ],
    { cwd: root, maxBuffer: 64 * 1024 * 1024 }
  )

  execFileSync("tar", ["-xf", "-"], { cwd, input: tree })

  const run = (command: string, ...args: string[]) =>
    execFileSync(command, args, { cwd, timeout: 90_000, stdio: "inherit" })

  run("bun", "install", "--frozen-lockfile", "--ignore-scripts")
  run("node_modules/.bin/tsc", "-p", "tsconfig.build.json")
  run("bun", "install", "--frozen-lockfile", "--ignore-scripts", "--force")
  run("node_modules/.bin/tsc", "-p", "packages/playground-contracts/tsconfig.build.json")
}

const bundle = async (cwd: string, entry: Entry) => {
  assert(process.env.PLAYGROUND_EVIDENCE_DIRECTORY)
  const out = resolve(process.env.PLAYGROUND_EVIDENCE_DIRECTORY)
  const worker = join(cwd, "apps/playground-worker")
  const version = cwd === root ? "current" : commit
  const outfile = join(cwd === root ? out : worker, `${entry}.mjs`)

  const result = await build({
    absWorkingDir: worker,
    stdin: {
      contents: `export * from "./tests/integration/${entry}.ts"; export {Effect} from "effect"`,
      resolveDir: worker
    },
    outfile,
    bundle: true,
    platform: "node",
    format: "esm",
    metafile: true,
    external: ["node:*", "effect", "effect/*", "pg", "@effect/sql-pg/*"]
  })

  const inputs = Object.keys(result.metafile.inputs).filter((path) => path !== "<stdin>")
  assert.equal(inputs.filter((path) => path.endsWith("/worker/Capability.js")).length, 1)
  const hash = (path: string) => createHash("sha256").update(fs.readFileSync(path)).digest("hex")

  fs.writeFileSync(
    join(out, `${entry}-${version}.json`),
    JSON.stringify(
      {
        version,
        sha256: hash(outfile),
        inputs: inputs.map((path) => [path, hash(resolve(worker, path))])
      },
      null,
      2
    )
  )

  return pathToFileURL(outfile).href
}

export type Counter = typeof import("./DemoCounterProbe.js") & { Effect: typeof import("effect/Effect") }
export const currentCounter = async (): Promise<Counter> => import(await bundle(root, "DemoCounterProbe"))

export const withOriginal = async <A>(entry: Entry, use: (url: string) => Promise<A>) => {
  using checkout = fs.mkdtempDisposableSync(join(tmpdir(), "effect-jobs-original-"))
  historical(checkout.path)

  return await use(await bundle(checkout.path, entry))
}
