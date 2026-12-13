// Qualification FFI: build output and executed host output have distinct provenance.
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { Schema } from "effect"

const hash = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex")

const decodePointer = Schema.decodeSync(Schema.fromJsonString(Schema.Struct({ directory: Schema.String })))

export const nativeDirectory = (root: string) => {
  const pointer = resolve(root, "apps/playground-worker/dist/native.json")

  return decodePointer(readFileSync(pointer, "utf8")).directory
}

const decodeAssets = Schema.decodeSync(
  Schema.fromJsonString(Schema.Struct({ assets: Schema.NonEmptyString }))
)

export const nativeAssets = (root: string) =>
  decodeAssets(readFileSync(resolve(nativeDirectory(root), "manifest.json"), "utf8")).assets

const decodeManifest = Schema.decodeSync(
  Schema.fromJsonString(
    Schema.Struct({ modules: Schema.Array(Schema.Struct({ path: Schema.String, sha256: Schema.String })) })
  )
)

const decodeCleanup = Schema.decodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      code: Schema.Number,
      httpClosed: Schema.Boolean,
      artifactHashes: Schema.Record(Schema.String, Schema.String)
    })
  )
)

export const collectNativeBuild = (root: string) => {
  const pointer = resolve(root, "apps/playground-worker/dist/native.json")
  const manifest = resolve(nativeDirectory(root), "manifest.json")
  const { modules } = decodeManifest(readFileSync(manifest, "utf8"))
  assert.ok(modules.length > 0, "Native modules required")
  const moduleHashes: Record<string, string> = {}

  for (const module of modules) {
    assert.equal(hash(module.path), module.sha256, "Native build module hash mismatch")
    moduleHashes[module.path] = module.sha256
  }

  return {
    pointer,
    pointerSha256: hash(pointer),
    manifest,
    manifestSha256: hash(manifest),
    moduleHashes
  }
}

export const collectNativeHost = (directory: string) => {
  const cleanup = resolve(directory, "cleanup.json")
  const receipt = decodeCleanup(readFileSync(cleanup, "utf8"))
  assert.equal(receipt.code, 0, "Native host must exit successfully")
  assert.equal(receipt.httpClosed, true, "Native host HTTP must close")
  assert.ok(Object.keys(receipt.artifactHashes).length > 0, "Executed host modules required")

  for (const [path, expected] of Object.entries(receipt.artifactHashes)) {
    assert.equal(hash(resolve(directory, path)), expected, "Executed host module hash mismatch")
  }

  return { directory, cleanupSha256: hash(cleanup), moduleHashes: receipt.artifactHashes }
}

if (import.meta.main) {
  if (process.argv[2] === "--host") {
    const directory = process.argv[3]
    assert(directory, "Expected native host directory")
    console.log(JSON.stringify(collectNativeHost(directory)))
  } else {
    console.log(JSON.stringify(collectNativeBuild(process.cwd())))
  }
}
