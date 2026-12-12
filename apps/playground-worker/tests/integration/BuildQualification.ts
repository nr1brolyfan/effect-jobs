import { createHash } from "node:crypto"
import { mkdirSync, writeFileSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import { build } from "esbuild"

const { collectNativeBuild } = (await import(
  new URL("./NativeArtifacts.ts", import.meta.url).href
)) as typeof import("./NativeArtifacts.js")

const target = process.env.D6_RESOURCE_DIRECTORY

if (!target) {
  throw new Error("Expected D6_RESOURCE_DIRECTORY for qualification artifacts")
}

const directory = resolve(target)
mkdirSync(directory, { recursive: true })

for (const name of ["RepairPg", "RepairHistorical", "SchemaEntry"]) {
  await build({
    entryPoints: [`apps/playground-worker/tests/integration/${name}.ts`],
    bundle: true,
    platform: "node",
    format: "esm",
    external: ["node:*", "effect", "effect/*", "effect-jobs/*"],
    outfile: `${directory}/${name === "SchemaEntry" ? "Migrations" : name}.mjs`
  })
}

const paths = [
  "apps/playground/dist/Client.js",
  "apps/playground/dist/Jobs.css",
  ...["RepairPg", "RepairHistorical", "Migrations"].map((name) => `${directory}/${name}.mjs`)
]

writeFileSync(
  `${directory}/artifacts.json`,
  JSON.stringify(
    {
      nativeBuild: collectNativeBuild(process.cwd()),
      files: Object.fromEntries(
        paths.map((path) => [path, createHash("sha256").update(readFileSync(path)).digest("hex")])
      )
    },
    null,
    2
  )
)
