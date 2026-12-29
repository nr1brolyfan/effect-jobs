/// <reference lib="es2024.promise" />
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join, relative } from "node:path"
import * as Schema from "effect/Schema"
import { build } from "esbuild"
import { Miniflare, convertV4MiniflareOptions } from "miniflare"

export { Miniflare, convertV4MiniflareOptions }
export const compatibilityDate = "2026-10-01"
const require = createRequire(import.meta.url)

const workerd = Schema.decodeUnknownSync(
  Schema.Struct({
    default: Schema.NonEmptyString,
    version: Schema.Literal("1.20261006.1")
  })
)(createRequire(require.resolve("miniflare"))("workerd"))

export const workerdBinary = workerd.default
const sha256 = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex")
const manifest = Schema.decodeSync(Schema.fromJsonString(Schema.Struct({ version: Schema.NonEmptyString })))

const version = (name: string, root = import.meta.dirname) =>
  manifest(readFileSync(join(root, "node_modules", name, "package.json"), "utf8")).version

// All three independent Workers run on the atomicity fixture's npm lock.
// A packed Worker must instead resolve its entire application from its consumer.
export const bundleWorker = async (directory: string, deadlineMs: number, packed?: string) => {
  const root = packed ?? directory
  const effectRoot = packed ?? import.meta.dirname
  assert.equal(process.env.MINIFLARE_WORKERD_PATH, undefined, "use Miniflare's locked workerd")

  const pins = {
    esbuild: version("esbuild"),
    effect: version("effect", effectRoot),
    alchemy: version("alchemy"),
    alchemyCloudflare: version("@alchemy.run/cloudflare"),
    miniflare: version("miniflare"),
    workerd: workerd.version
  }

  assert.deepEqual(pins, {
    esbuild: "0.28.2",
    effect: "4.1.3",
    alchemy: "2.0.0-beta.85",
    alchemyCloudflare: "2.0.0-beta.85",
    miniflare: "5.20261006.1-alpha",
    workerd: "1.20261006.1"
  })

  const workerdVersion = execFileSync(workerdBinary, ["--version"], {
    encoding: "utf8",
    timeout: deadlineMs
  }).trim()

  assert.match(workerdVersion, /\b2026-10-06\b/)

  const bundle = await build({
    absWorkingDir: root,
    // Resolve the example's public imports against source in the unbuilt checkout.
    ...(packed ? {} : { tsconfig: join(directory, "tsconfig.json") }),
    entryPoints: ["Worker.mts"],
    bundle: true,
    write: false,
    metafile: true,
    format: "esm",
    target: "es2022",
    external: ["cloudflare:workers"],
    plugins: packed
      ? []
      : [
          {
            name: "fixture-effect",
            setup(builder) {
              builder.onResolve({ filter: /^effect(?:\/|$)/ }, (args) => ({
                path: require.resolve(args.path)
              }))
            }
          }
        ]
  })

  const inputs = Object.keys(bundle.metafile.inputs)
  const effectModules = inputs.filter((path) => /(?:^|\/)node_modules\/effect\//.test(path))
  const prefix = relative(root, join(effectRoot, "node_modules/effect")) + "/"
  assert(effectModules.length > 0 && effectModules.every((path) => path.startsWith(prefix)))
  assert(bundle.outputFiles[0])
  const script = bundle.outputFiles[0].text

  console.log(
    JSON.stringify({
      ...pins,
      node: process.version,
      compatibilityDate,
      deadlineMs,
      workerdVersion,
      worker: packed === undefined ? "source" : "installed archive",
      workerdBinarySha256: sha256(await readFile(workerdBinary)),
      harnessLockSha256: sha256(await readFile(join(import.meta.dirname, "package-lock.json"))),
      bundleSha256: sha256(script),
      effectModules: effectModules.length
    })
  )

  return { script, inputs }
}

export const deadline =
  (ms: number) =>
  async <A>(label: string, operation: Promise<A>) => {
    let timer: ReturnType<typeof setTimeout> | undefined

    try {
      return await Promise.race([
        operation,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`${label} exceeded ${ms} ms`)), ms)
        })
      ])
    } finally {
      clearTimeout(timer)
    }
  }

export type Observer = (request: { url: string; json(): Promise<unknown> }) => Response | Promise<Response>
interface Store {
  restart: () => Promise<void>
  call(
    this: void,
    path: string,
    options?: { status?: number; method?: string; body?: string }
  ): Promise<{ body: string; headers: { get(name: string): string | null } }>
}

export const withStore = async (
  options: {
    name: string
    script: string
    deadlineMs: number
    observer: Observer
  },
  run: (store: Store) => Promise<void>
) => {
  const bounded = deadline(options.deadlineMs)
  const resourcePersistencePath = await mkdtemp(join(tmpdir(), `${options.name}-`))
  let runtime: Miniflare | undefined

  const stop = async () => {
    const current = runtime
    runtime = undefined

    if (current) {
      await bounded("workerd disposal", current.dispose())
    }
  }

  const restart = async () => {
    await stop()

    runtime = new Miniflare({
      ...convertV4MiniflareOptions({
        name: options.name,
        modules: true,
        script: options.script,
        compatibilityDate,
        durableObjects: { STORE: { className: "Store", useSQLite: true } },
        cf: false,
        serviceBindings: { OBSERVE: options.observer }
      }),
      resourcePersistencePath
    })

    await bounded("workerd startup", runtime.ready)
  }

  const call: Store["call"] = (path, request = {}) => {
    assert(runtime)

    return bounded(
      path,
      (async () => {
        const response = await runtime.dispatchFetch("http://qualification.local" + path, {
          method: request.method ?? "GET",
          ...(request.body === undefined ? {} : { body: request.body }),
          signal: AbortSignal.timeout(options.deadlineMs)
        })

        const body = await response.text()
        assert.equal(response.status, request.status ?? 200, body)

        return { body, headers: response.headers }
      })()
    )
  }

  try {
    await restart()
    await run({ call, restart })
  } finally {
    try {
      await stop()
    } finally {
      await bounded(
        "temporary storage cleanup",
        rm(resourcePersistencePath, { recursive: true, force: true })
      )
    }
  }
}
