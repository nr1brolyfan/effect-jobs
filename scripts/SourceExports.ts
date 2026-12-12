import assert from "node:assert/strict"
import * as Schema from "effect/Schema"

export interface PublicModule {
  readonly subpath: string
  readonly name: string
  readonly source: string
  readonly import: string
  readonly types: string
}

const decodeManifest = Schema.decodeUnknownSync(
  Schema.Struct({ exports: Schema.Record(Schema.String, Schema.Unknown) })
)

const decodeTarget = Schema.decodeUnknownSync(
  Schema.Struct({ import: Schema.String, types: Schema.String }),
  { onExcessProperty: "error" }
)

// Repository tooling only: the build preserves src-relative module paths in dist.
export const publicModules = (manifest: unknown): ReadonlyArray<PublicModule> => {
  const parsed = decodeManifest(manifest)

  return Object.entries(parsed.exports).map(([subpath, value]) => {
    assert(subpath === "." || /^\.\/[A-Za-z][A-Za-z0-9]*$/.test(subpath))
    const target = decodeTarget(value)
    assert.match(target.import, /^\.\/dist\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+\.js$/)
    const stem = target.import.slice("./dist/".length, -".js".length)
    assert.equal(target.types, `./dist/${stem}.d.ts`)

    return {
      subpath,
      name: subpath === "." ? "index" : subpath.slice(2),
      source: `src/${stem}.ts`,
      import: target.import.slice(2),
      types: target.types.slice(2)
    }
  })
}
