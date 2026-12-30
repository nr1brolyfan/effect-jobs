import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { basename, dirname, join, resolve } from "node:path"
import * as Array from "effect/Array"
import * as Config from "effect/Config"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Record from "effect/Record"
import * as Schema from "effect/Schema"
import * as String from "effect/String"
import { assert } from "vitest"
import manifest from "../package.json" with { type: "json" }
import * as Snapshot from "../tests/qualification/DrizzleSnapshot.ts"
import { publicModules } from "./SourceExports.ts"

export const root = resolve(import.meta.dirname, "..")
export const filename = `${manifest.name}-${manifest.version}.tgz`

export const modules = publicModules(manifest)

export const checkManifest = () => {
  assert.strictEqual(process.version, "v24.15.0")
  assert.strictEqual(String.trim(execFileSync("npm", ["--version"], { encoding: "utf8" })), "11.12.1")
  assert.strictEqual(manifest.name, "effect-jobs")
  assert.strictEqual(manifest.version, "0.1.0-alpha.7")
  assert.strictEqual(manifest.private, false)
  assert.strictEqual(manifest.type, "module")
  assert.strictEqual(manifest.sideEffects, false)
  assert.strictEqual(manifest.license, "MIT")

  assert.deepEqual(manifest.publishConfig, {
    access: "public",
    registry: "https://registry.npmjs.org",
    tag: "alpha"
  })

  assert.deepEqual(Record.fromEntries(Array.map(modules, (entry) => [entry.subpath, entry.source])), {
    ".": "src/index.ts",
    "./testing": "src/TestJobs.ts",
    "./workflow": "src/WorkflowJob.ts",
    "./cli": "src/Cli.ts",
    "./alchemy": "src/Alchemy.ts",
    "./postgres": "src/Postgres.ts",
    "./sqlite": "src/Sqlite.ts"
  })

  assert.deepEqual(manifest.peerDependencies, {
    effect: "4.2.2",
    alchemy: "2.0.0-beta.88",
    "drizzle-orm": "0.0.0-preview-2d5cc5b"
  })

  assert.deepEqual(manifest.peerDependenciesMeta, {
    alchemy: { optional: true },
    "drizzle-orm": { optional: true }
  })

  assert.strictEqual(manifest.devDependencies.effect, manifest.peerDependencies.effect)
  assert.strictEqual(manifest.devDependencies.alchemy, manifest.peerDependencies.alchemy)
  Snapshot.checkDevelopmentPin(manifest)

  const rows = Array.filter(
    String.split(readFileSync(join(root, "bun.lock"), "utf8"), "\n"),
    String.includes('["drizzle-orm@')
  )

  assert.lengthOf(rows, 1)
  const row = Array.head(rows)
  assert(Option.isSome(row))

  assert(
    String.includes(row.value, `["drizzle-orm@${Snapshot.drizzleSource}",`) &&
      String.includes(row.value, `"${Snapshot.drizzleIntegrity}"`)
  )

  const fields: Readonly<Record<string, unknown>> = manifest

  Array.forEach(
    ["dependencies", "optionalDependencies", "bundledDependencies", "bundleDependencies"],
    (field) => {
      assert(!Record.has(fields, field), `Unexpected ${field}`)
    }
  )

  Array.forEach(Record.keys(manifest.scripts), (key) =>
    assert.notMatch(key, /^(pre|post)?(install|prepare|publish|publishOnly|pack)$/)
  )
}

export const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown, { space: 2 }))
export const decodeJson = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown))

export const hashes = (path: string) => {
  const bytes = readFileSync(path)
  const sha512 = createHash("sha512").update(bytes).digest()

  return {
    sha256: createHash("sha256").update(bytes).digest("hex"),
    sha512: sha512.toString("hex"),
    integrity: `sha512-${sha512.toString("base64")}`
  }
}

export const readCandidate = Effect.fnUntraced(function* (path?: string, expected?: string) {
  const file = path ?? Option.getOrUndefined(yield* Config.option(Config.String("EFFECT_JOBS_ARCHIVE")))
  const handoff = expected ?? Option.getOrUndefined(yield* Config.option(Config.String("EFFECT_JOBS_SHA256")))
  assert(file, "EFFECT_JOBS_ARCHIVE must name the packed tarball")
  const archive = resolve(file)
  assert.strictEqual(basename(archive), filename)
  const digest = hashes(archive)
  const receipt = yield* decodeJson(readFileSync(join(dirname(archive), "artifact.json"), "utf8"))

  assert.deepEqual(
    receipt,
    { name: manifest.name, version: manifest.version, filename, ...digest },
    "Artifact receipt must deep-equal candidate"
  )

  assert(handoff === undefined || digest.sha256 === handoff, "Candidate differs from handoff")

  return { archive, ...digest }
})

export const candidate = (path?: string, expected?: string) =>
  // oxlint-disable-next-line effect-jobs/no-run-effect -- Synchronous release probes must surface archive mismatches directly to their callers.
  Effect.runSync(readCandidate(path, expected))
