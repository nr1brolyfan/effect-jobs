import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import * as Schema from "effect/Schema"
import type repository from "../../package.json"

export const effectVersion = "4.2.2"
export const drizzleVersion = "0.0.0-preview-2d5cc5b"
export const drizzleSource =
  "https://pkg.pr.new/drizzle-team/drizzle-orm/drizzle-orm@2d5cc5bb70c47cbba6ce7c9f1a04503073b91caf"
export const drizzleIntegrity =
  "sha512-1coSwCA6KOXEMvCFkMYBF2PH64f/OSHMqxYNCjwIb876YE3naSelqw0otH+FDHmYJBp61CnYI0VAnkndie8C0w=="

type PeerManifest = Pick<typeof repository, "peerDependencies" | "peerDependenciesMeta">

export const checkPeer = (manifest: PeerManifest) => {
  assert.equal(manifest.peerDependencies.effect, effectVersion)
  assert.equal(manifest.peerDependencies["drizzle-orm"], drizzleVersion)
  assert.equal(manifest.peerDependenciesMeta["drizzle-orm"].optional, true)
}

export const checkDevelopmentPin = (manifest: PeerManifest & Pick<typeof repository, "devDependencies">) => {
  checkPeer(manifest)
  assert.equal(manifest.devDependencies["drizzle-orm"], drizzleSource)
}

const Package = Schema.Struct({
  version: Schema.String,
  resolved: Schema.String.pipe(Schema.optionalKey),
  integrity: Schema.String.pipe(Schema.optionalKey)
})

const decodeLock = Schema.decodeSync(
  Schema.fromJsonString(Schema.Struct({ packages: Schema.Record(Schema.String, Schema.Unknown) }))
)

const decodePackage = Schema.decodeUnknownSync(Package)
const decodeInstalled = Schema.decodeSync(Schema.fromJsonString(Schema.Struct({ version: Schema.String })))

export const verifyDriverIsolation = (directory: string, driver: boolean) => {
  const lock = decodeLock(readFileSync(join(directory, "package-lock.json"), "utf8"))
  const packages = Object.keys(lock.packages)
  assert(!packages.some((path) => /node_modules\/(?:pg|@types\/pg|@effect\/sql-pg)$/.test(path)))

  assert.deepEqual(
    packages.filter((path) => path.endsWith("node_modules/drizzle-orm")),
    driver ? ["node_modules/drizzle-orm"] : []
  )

  assert.deepEqual(
    packages.filter((path) => path.endsWith("node_modules/effect")),
    ["node_modules/effect"]
  )
}

export const checkInstalledGraph = (directory: string, peers: Readonly<Record<string, string>> = {}) => {
  const lock = decodeLock(readFileSync(join(directory, "package-lock.json"), "utf8"))
  const expected = { effect: effectVersion, "drizzle-orm": drizzleVersion, ...peers }
  const resolved: Record<string, typeof Package.Type> = {}

  for (const [name, pin] of Object.entries(expected)) {
    const paths = Object.keys(lock.packages).filter((p) => p.endsWith(`node_modules/${name}`))
    assert.deepEqual(paths, [`node_modules/${name}`], `single physical ${name}`)

    const installed = decodeInstalled(
      readFileSync(join(directory, "node_modules", name, "package.json"), "utf8")
    )

    const entry = decodePackage(lock.packages[`node_modules/${name}`])
    assert.equal(installed.version, pin, `actual resolved ${name}`)
    assert.equal(entry.version, pin)

    if (name === "drizzle-orm") {
      assert.equal(entry.resolved, drizzleSource)
      assert.equal(entry.integrity, drizzleIntegrity)
    }

    resolved[name] = entry
  }

  return resolved
}
