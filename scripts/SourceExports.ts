import * as Array from "effect/Array"
import * as Boolean from "effect/Boolean"
import * as Record from "effect/Record"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import * as String from "effect/String"
import { assert } from "vitest"

export interface PublicModule {
  readonly subpath: string
  readonly name: string
  readonly source: string
  readonly import: string
  readonly types: string
}

const decodeManifest = Schema.decodeUnknownResult(
  Schema.Struct({ exports: Schema.Record(Schema.String, Schema.Unknown) })
)

const decodeTarget = Schema.decodeUnknownResult(
  Schema.Struct({ import: Schema.String, types: Schema.String }),
  { onExcessProperty: "error" }
)

// Repository tooling only: the build preserves src-relative module paths in dist.
export const publicModules = (manifest: unknown): ReadonlyArray<PublicModule> => {
  const parsed = Result.match(decodeManifest(manifest), {
    onFailure: (error) => assert.fail(error.message),
    onSuccess: (value) => value
  })

  return Array.map(Record.toEntries(parsed.exports), ([subpath, value]) => {
    assert(subpath === "." || /^\.\/[A-Za-z][A-Za-z0-9]*$/.test(subpath))

    const target = Result.match(decodeTarget(value), {
      onFailure: (error) => assert.fail(error.message),
      onSuccess: (decoded) => decoded
    })

    assert.match(target.import, /^\.\/dist\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+\.js$/)
    const stem = String.slice(target.import, "./dist/".length, -".js".length)
    assert.strictEqual(target.types, `./dist/${stem}.d.ts`)

    return {
      subpath,
      name: Boolean.match(subpath === ".", {
        onTrue: () => "index",
        onFalse: () => String.slice(subpath, 2)
      }),
      source: `src/${stem}.ts`,
      import: String.slice(target.import, 2),
      types: String.slice(target.types, 2)
    }
  })
}
