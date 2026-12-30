import { readFileSync } from "node:fs"
import { join } from "node:path"
import * as Array from "effect/Array"
import * as Boolean from "effect/Boolean"
import * as Record from "effect/Record"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import * as Str from "effect/String"
import { assert } from "vitest"
import type repository from "../../package.json"

export const effectVersion = "4.2.2"
export const drizzleVersion = "0.0.0-preview-2d5cc5b"
export const drizzleSource =
  "https://pkg.pr.new/drizzle-team/drizzle-orm/drizzle-orm@2d5cc5bb70c47cbba6ce7c9f1a04503073b91caf"
export const drizzleIntegrity =
  "sha512-1coSwCA6KOXEMvCFkMYBF2PH64f/OSHMqxYNCjwIb876YE3naSelqw0otH+FDHmYJBp61CnYI0VAnkndie8C0w=="

type PeerManifest = Pick<typeof repository, "peerDependencies" | "peerDependenciesMeta">

export const checkPeer = (manifest: PeerManifest) => {
  assert.strictEqual(manifest.peerDependencies.effect, effectVersion)
  assert.strictEqual(manifest.peerDependencies["drizzle-orm"], drizzleVersion)
  assert.strictEqual(manifest.peerDependenciesMeta["drizzle-orm"].optional, true)
}

export const checkDevelopmentPin = (manifest: PeerManifest & Pick<typeof repository, "devDependencies">) => {
  checkPeer(manifest)
  assert.strictEqual(manifest.devDependencies["drizzle-orm"], drizzleSource)
}

const validated = <A>(result: Result.Result<A, Schema.SchemaError>) =>
  Result.match(result, {
    onFailure: (error): never => {
      // oxlint-disable-next-line effect-jobs/no-throw -- Synchronous qualification callers receive the original schema error.
      throw error
    },
    onSuccess: (value) => value
  })

const Package = Schema.Struct({
  version: Schema.String,
  resolved: Schema.String.pipe(Schema.optionalKey),
  integrity: Schema.String.pipe(Schema.optionalKey)
})

const decodeLock = Schema.decodeResult(
  Schema.fromJsonString(Schema.Struct({ packages: Schema.Record(Schema.String, Schema.Unknown) }))
)

const decodePackage = Schema.decodeUnknownResult(Package)
const decodeInstalled = Schema.decodeResult(Schema.fromJsonString(Schema.Struct({ version: Schema.String })))

export const verifyDriverIsolation = (directory: string, driver: boolean) => {
  const lock = validated(decodeLock(readFileSync(join(directory, "package-lock.json"), "utf8")))
  const packages = Record.keys(lock.packages)
  assert(!Array.some(packages, (path) => /node_modules\/(?:pg|@types\/pg|@effect\/sql-pg)$/.test(path)))

  assert.deepEqual(
    Array.filter(packages, (path) => Str.endsWith(path, "node_modules/drizzle-orm")),
    Boolean.match(driver, { onTrue: () => ["node_modules/drizzle-orm"], onFalse: () => [] })
  )

  assert.deepEqual(
    Array.filter(packages, (path) => Str.endsWith(path, "node_modules/effect")),
    ["node_modules/effect"]
  )
}

export const checkInstalledGraph = (
  directory: string,
  peers: Readonly<Record<string, string>> = {}
): Record<string, typeof Package.Type> => {
  const lock = validated(decodeLock(readFileSync(join(directory, "package-lock.json"), "utf8")))
  const expected: Record<string, string> = { effect: effectVersion, "drizzle-orm": drizzleVersion, ...peers }

  return Record.map(expected, (pin, name) => {
    const paths = Array.filter(Record.keys(lock.packages), (p) => Str.endsWith(p, `node_modules/${name}`))
    assert.deepEqual(paths, [`node_modules/${name}`], `single physical ${name}`)

    const installed = validated(
      decodeInstalled(readFileSync(join(directory, "node_modules", name, "package.json"), "utf8"))
    )

    const entry = validated(decodePackage(lock.packages[`node_modules/${name}`]))
    assert.strictEqual(installed.version, pin, `actual resolved ${name}`)
    assert.strictEqual(entry.version, pin)

    Boolean.match(name === "drizzle-orm", {
      onFalse: () => undefined,
      onTrue: () => {
        assert.strictEqual(entry.resolved, drizzleSource)
        assert.strictEqual(entry.integrity, drizzleIntegrity)
      }
    })

    return entry
  })
}
