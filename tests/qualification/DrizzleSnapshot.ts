import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import * as Schema from "effect/Schema"
import type repository from "../../package.json"

export const effectVersion = "4.1.3"
export const drizzleVersion = "1.0.0-rc.6-effect-jobs.1"
export const drizzleSource =
  "https://raw.githubusercontent.com/nr1brolyfan/drizzle-orm/3f651f2bce7edf64f1217a1cfb6ed3d2e6e9c54b/fork-artifacts/drizzle-orm-1.0.0-rc.6-effect-jobs.1.tgz"
export const drizzleIntegrity =
  "sha512-rP3Z9XbX0I3d7AuiIUQXcseQSOIanjCWHrRfh54AE3Ltyw9TUdPcuHosK2pT1vt+pAoHawFiBbOhz71yYza8og=="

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
