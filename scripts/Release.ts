import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { basename, dirname, join, resolve } from "node:path"
import manifest from "../package.json" with { type: "json" }
import * as Snapshot from "../tests/qualification/DrizzleSnapshot.ts"
import { publicModules } from "./SourceExports.ts"

export const root = resolve(import.meta.dirname, "..")
export const filename = `${manifest.name}-${manifest.version}.tgz`

export const modules = publicModules(manifest)

export const checkManifest = () => {
  assert.equal(process.version, "v24.15.0")
  assert.equal(execFileSync("npm", ["--version"], { encoding: "utf8" }).trim(), "11.12.1")
  assert.equal(manifest.name, "effect-jobs")
  assert.equal(manifest.version, "0.1.0-alpha.7")
  assert.equal(manifest.private, false)
  assert.equal(manifest.type, "module")
  assert.equal(manifest.sideEffects, false)
  assert.equal(manifest.license, "MIT")

  assert.deepEqual(manifest.publishConfig, {
    access: "public",
    registry: "https://registry.npmjs.org",
    tag: "alpha"
  })

  assert.deepEqual(Object.fromEntries(modules.map((entry) => [entry.subpath, entry.source])), {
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

  assert.equal(manifest.devDependencies.effect, manifest.peerDependencies.effect)
  assert.equal(manifest.devDependencies.alchemy, manifest.peerDependencies.alchemy)
  Snapshot.checkDevelopmentPin(manifest)

  const rows = readFileSync(join(root, "bun.lock"), "utf8")
    .split("\n")
    .filter((line) => line.includes('["drizzle-orm@'))

  assert.equal(rows.length, 1)

  assert(
    rows[0]?.includes(`["drizzle-orm@${Snapshot.drizzleSource}",`) &&
      rows[0].includes(`"${Snapshot.drizzleIntegrity}"`)
  )

  for (const field of ["dependencies", "optionalDependencies", "bundledDependencies", "bundleDependencies"]) {
    assert(!Object.hasOwn(manifest, field), `Unexpected ${field}`)
  }

  for (const key of Object.keys(manifest.scripts)) {
    assert.doesNotMatch(key, /^(pre|post)?(install|prepare|publish|publishOnly|pack)$/)
  }
}

export const hashes = (path: string) => {
  const bytes = readFileSync(path)
  const sha512 = createHash("sha512").update(bytes).digest()

  return {
    sha256: createHash("sha256").update(bytes).digest("hex"),
    sha512: sha512.toString("hex"),
    integrity: `sha512-${sha512.toString("base64")}`
  }
}

export const candidate = (
  path = process.env["EFFECT_JOBS_ARCHIVE"],
  expected = process.env["EFFECT_JOBS_SHA256"]
) => {
  assert(path, "EFFECT_JOBS_ARCHIVE must name the packed tarball")
  const archive = resolve(path)
  assert.equal(basename(archive), filename)
  const digest = hashes(archive)
  const receipt: unknown = JSON.parse(readFileSync(join(dirname(archive), "artifact.json"), "utf8"))
  assert.deepEqual(receipt, { name: manifest.name, version: manifest.version, filename, ...digest })

  if (expected !== undefined) {
    assert.equal(digest.sha256, expected, "Candidate differs from handoff")
  }

  return { archive, ...digest }
}
