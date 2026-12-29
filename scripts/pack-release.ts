import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import * as fs from "node:fs"
import { join, resolve } from "node:path"
import manifest from "../package.json" with { type: "json" }
import { checkManifest, filename, hashes, root } from "./Release.ts"

checkManifest()

const directory = resolve(
  process.env["EFFECT_JOBS_ARTIFACT_DIRECTORY"] ?? join(root, ".toolchain/release/artifact")
)

fs.mkdirSync(directory, { recursive: true })
const archive = join(directory, filename)
assert(fs.readdirSync(directory).length === 0, "Use a fresh empty artifact directory")
using scratch = fs.mkdtempDisposableSync(join(directory, "pack-"))

const output = execFileSync(
  "npm",
  ["pack", "--ignore-scripts", "--json", "--pack-destination", scratch.path],
  {
    cwd: root,
    timeout: 60000,
    encoding: "utf8"
  }
)

fs.copyFileSync(join(scratch.path, filename), archive, fs.constants.COPYFILE_EXCL)
fs.writeFileSync(join(directory, "npm-pack.json"), output, { flag: "wx" })

fs.writeFileSync(
  join(directory, "artifact.json"),
  JSON.stringify(
    {
      name: manifest.name,
      version: manifest.version,
      filename,
      ...hashes(archive)
    },
    null,
    2
  ) + "\n",
  { flag: "wx" }
)

console.log(archive)
