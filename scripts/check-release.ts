import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { posix, resolve } from "node:path"
import manifest from "../package.json" with { type: "json" }
import { checkDevelopmentPin } from "../tests/qualification/DrizzleSnapshot.ts"
import { releaseImports } from "./release-imports.ts"

assert(process.env.EFFECT_JOBS_ARCHIVE, "EFFECT_JOBS_ARCHIVE is required")
const archive = resolve(process.env.EFFECT_JOBS_ARCHIVE)

const run = (command: string, args: string[]) =>
  execFileSync(command, args, { timeout: 60000, encoding: "utf8" })

const entries = run("tar", ["-tzf", archive]).trim().split("\n")

assert(
  entries.every((entry) =>
    /^package\/(dist\/|specs\/|docs\/observability(?:-checklist)?\.md$|package.json$|README.md$|CHANGELOG.md$|LICENSE$)/.test(
      entry
    )
  )
)

assert.deepEqual(
  JSON.parse(run("tar", ["-xOf", archive, "package/package.json"])),
  manifest,
  "Archive manifest must match final repository metadata"
)

checkDevelopmentPin(manifest)
assert.equal(manifest.name, "effect-jobs")
assert.equal(manifest.private, false)
assert.match(manifest.version, /^\d+\.\d+\.\d+-alpha\.\d+(?:-effect\.4\.\d+\.\d+\.local\.\d+)?$/)

assert.deepEqual(manifest.publishConfig, {
  access: "public",
  registry: "https://registry.npmjs.org",
  tag: "alpha"
})

assert(
  Object.keys(manifest.scripts).every(
    (key) =>
      ![
        "preinstall",
        "install",
        "postinstall",
        "prepare",
        "prepublish",
        "prepublishOnly",
        "prepack",
        "postpack",
        "publish",
        "postpublish"
      ].includes(key)
  ),
  "Consumer/publish lifecycle scripts must be absent"
)

assert(
  !(
    "dependencies" in manifest &&
    manifest.dependencies &&
    Object.hasOwn(manifest.dependencies, "effect-auth-core")
  )
)

for (const target of Object.values(manifest.exports)) {
  for (const path of Object.values(target)) {
    assert(entries.includes(`package/${path.slice(2)}`))
  }
}

const graph = { javascriptFiles: 0, declarationFiles: 0, externalImports: new Set<string>() }

const sources = entries
  .filter((entry) => /\.(js|d\.ts)$/.test(entry))
  .map((entry) => ({ filename: entry, source: run("tar", ["-xOf", archive, entry]) }))

const importsByFile = new Map(releaseImports(sources).map((entry) => [entry.filename, entry.imports]))

for (const { filename: entry, source } of sources) {
  if (entry.endsWith(".js")) {
    graph.javascriptFiles++
  } else {
    graph.declarationFiles++
  }

  assert(!/effect-auth/.test(source), `Private auth dependency in ${entry}`)
  const imports = importsByFile.get(entry)
  assert(imports, `Missing import graph for ${entry}`)

  for (const specifier of imports) {
    if (specifier.startsWith(".")) {
      const target = posix.normalize(posix.join(posix.dirname(entry), specifier))
      assert(target.startsWith("package/dist/"), `Escaping relative import in ${entry}`)
      const filename = entry.endsWith(".d.ts") ? target.replace(/\.js$/, ".d.ts") : target
      assert(entries.includes(filename), `Missing relative import ${specifier} in ${entry}`)
    } else {
      assert(
        /^(effect(?:\/|$)|node:|drizzle-orm(?:\/|$))/.test(specifier),
        `Unexpected dependency ${specifier}`
      )

      graph.externalImports.add(specifier)
    }
  }

  if (entry.endsWith(".js")) {
    assert(!/process\.env/.test(source), `Environment access in ${entry}`)
  }
}

// Payload files match final bytes. npm may normalize package.json whitespace;
// manifest semantic equality is checked above. Check graph errors first so
// adversarial import controls exercise that boundary independently.
for (const entry of entries) {
  if (entry.endsWith("/") || entry === "package/package.json") {
    continue
  }

  const packed = execFileSync("tar", ["-xOf", archive, entry], { timeout: 60000 })

  assert.deepEqual(
    packed,
    readFileSync(resolve(import.meta.dirname, "..", entry.slice("package/".length))),
    `Packed byte mismatch: ${entry}`
  )
}

const metadataOnly = process.argv.includes("--metadata-only")

assert(
  !manifest.version.includes(".local.") || metadataOnly,
  "Local candidates require --metadata-only; publication is outside qualification"
)

const dryRun = metadataOnly
  ? "NotTested: npm publish (including dry-run) deliberately not invoked"
  : JSON.parse(
      run("npm", [
        "publish",
        archive,
        "--dry-run",
        "--ignore-scripts",
        "--tag",
        "alpha",
        "--access",
        "public",
        "--registry",
        "https://registry.npmjs.org",
        "--json"
      ])
    )

console.log(
  JSON.stringify(
    {
      version: manifest.version,
      fileCount: entries.length,
      sha256: createHash("sha256").update(readFileSync(archive)).digest("hex"),
      graph: { ...graph, externalImports: [...graph.externalImports].sort() },
      dryRun
    },
    null,
    2
  )
)
