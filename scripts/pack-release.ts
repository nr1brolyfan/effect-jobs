import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import * as fs from "node:fs"
import { join, resolve } from "node:path"
import manifest from "../package.json" with { type: "json" }

const root = resolve(import.meta.dirname, "..")
assert.equal(manifest.name, "effect-jobs")
assert.match(manifest.version, /^\d+\.\d+\.\d+-alpha\.\d+(?:-effect\.4\.\d+\.\d+\.local\.\d+)?$/)
assert.equal(manifest.private, false)
assert.equal(manifest.publishConfig.tag, "alpha")
assert.equal(process.version, "v24.15.0")

const directory = resolve(
  process.env.EFFECT_JOBS_ARTIFACT_DIRECTORY ?? join(root, ".toolchain/release/artifact")
)

fs.mkdirSync(directory, { recursive: true })
const archive = join(directory, `${manifest.name}-${manifest.version}.tgz`)
assert(!fs.existsSync(archive), "Immutable archive exists; do not overwrite qualified bytes")

const output = execFileSync("npm", ["pack", "--ignore-scripts", "--json", "--pack-destination", directory], {
  cwd: root,
  timeout: 60000,
  encoding: "utf8"
})

const bytes = fs.readFileSync(archive)

const digest = (algorithm: "sha256" | "sha512", encoding: "hex" | "base64" = "hex") =>
  createHash(algorithm).update(bytes).digest(encoding)

fs.writeFileSync(
  join(directory, "artifact.json"),
  JSON.stringify(
    {
      name: manifest.name,
      version: manifest.version,
      filename: archive,
      sha256: digest("sha256"),
      sha512: digest("sha512"),
      integrity: `sha512-${digest("sha512", "base64")}`,
      npmPack: JSON.parse(output)
    },
    null,
    2
  ) + "\n"
)

console.log(archive)
