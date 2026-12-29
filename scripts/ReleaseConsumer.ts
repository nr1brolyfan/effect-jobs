import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import * as fs from "node:fs"
import { createRequire } from "node:module"
import { basename, join, relative } from "node:path"
import * as Schema from "effect/Schema"
import manifest from "../package.json" with { type: "json" }
import * as Snapshot from "../tests/qualification/DrizzleSnapshot.ts"
import { installedConsumer } from "./InstalledConsumer.ts"
import { candidate, modules, root } from "./Release.ts"

const decodeLock = Schema.decodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      packages: Schema.Record(
        Schema.String,
        Schema.Struct({
          version: Schema.String.pipe(Schema.optionalKey),
          integrity: Schema.String.pipe(Schema.optionalKey),
          resolved: Schema.String.pipe(Schema.optionalKey)
        })
      )
    })
  )
)

export const qualify = (suite: "public" | "public-api" | "creation-time") => {
  const artifact = candidate()

  execFileSync(process.execPath, [join(root, "scripts/check-release.ts")], {
    stdio: "inherit",
    timeout: 120_000
  })

  using fixture = installedConsumer(suite)
  const cwd = fixture.directory

  const json = (file: string, value: unknown) =>
    fs.writeFileSync(join(cwd, file), JSON.stringify(value, null, 2) + "\n")

  const read = (file: string) => fs.readFileSync(join(cwd, file), "utf8")
  const decodeVersion = Schema.decodeSync(Schema.fromJsonString(Schema.Struct({ version: Schema.String })))

  const run = (name: string, command: string, args: string[], expected = 0) => {
    const result = spawnSync(command, args, {
      cwd,
      env: { PATH: process.env["PATH"], HOME: cwd, TMPDIR: cwd, CI: "true", BUN_CONFIG_NO_INSTALL: "1" },
      encoding: "utf8",
      timeout: 180_000,
      maxBuffer: 8 * 1024 * 1024
    })

    const output = (result.stdout ?? "") + (result.stderr ?? "")
    fs.writeFileSync(join(cwd, `${name}.log`), output)
    assert.ifError(result.error)
    assert.equal(result.status, expected, `See ${fixture.evidence}/${name}.log`)

    return output
  }

  const adapters = suite === "public-api"

  const pins = {
    effect: Snapshot.effectVersion,
    typescript: "7.0.2",
    "@types/node": "26.4.1",
    ...(adapters
      ? {
          alchemy: manifest.peerDependencies.alchemy,
          "drizzle-orm": Snapshot.drizzleSource,
          // Alchemy's public declarations reference both modules.
          "@types/react": "19.3.0",
          "@effect/platform-node": Snapshot.effectVersion
        }
      : {})
  }

  json("package.json", {
    private: true,
    type: "module",
    dependencies: { ...pins, "effect-jobs": `file:${artifact.archive}` }
  })

  const flags = ["--strict-peer-deps", "--ignore-scripts", "--no-audit", "--no-fund"]
  run("install", "npm", ["install", ...flags])
  const lock = read("package-lock.json")
  const { packages } = decodeLock(lock)
  const installed = packages["node_modules/effect-jobs"]
  assert.equal(installed?.resolved, `file:${relative(cwd, artifact.archive)}`)
  assert.equal(installed?.integrity, artifact.integrity)
  Snapshot.verifyDriverIsolation(cwd, adapters)

  if (adapters) {
    Snapshot.checkInstalledGraph(cwd, { alchemy: manifest.peerDependencies.alchemy })
  } else {
    assert(!Object.keys(packages).some((path) => path.endsWith("node_modules/alchemy")))
  }

  run("frozen", "npm", ["ci", ...flags])
  assert.equal(read("package-lock.json"), lock)
  run("tree", "npm", ["ls", "--all"])
  const packageDir = join(cwd, "node_modules/effect-jobs")
  assert.deepEqual(JSON.parse(read("node_modules/effect-jobs/package.json")), manifest)
  const caller = createRequire(join(cwd, "Consumer.mts"))

  for (const entry of modules) {
    const file = join(packageDir, entry.import)
    assert.equal(createRequire(file).resolve("effect"), caller.resolve("effect"))
  }

  for (const [name, pin] of Object.entries({ ...pins, "effect-jobs": manifest.version })) {
    const path = `node_modules/${name}`

    assert.deepEqual(
      Object.keys(packages).filter((key) => key.endsWith(path)),
      [path]
    )

    assert.equal(packages[path]?.version, name === "drizzle-orm" ? Snapshot.drizzleVersion : pin)
    assert.equal(decodeVersion(read(`${path}/package.json`)).version, packages[path]?.version)
  }

  const copy = (path: string) =>
    fs.copyFileSync(join(root, "tests/qualification", path), join(cwd, basename(path)))

  copy("release/Inert.mjs")
  copy("creation-time/Clock.mts")

  if (suite !== "creation-time") {
    copy("release/Consumer.mts")
  }

  if (adapters) {
    copy("api/Adapters.mts")
  }

  const compilerOptions = {
    target: "ES2022",
    module: "NodeNext",
    moduleResolution: "NodeNext",
    types: ["node"],
    strict: true,
    exactOptionalPropertyTypes: true,
    noUncheckedIndexedAccess: true,
    verbatimModuleSyntax: true,
    skipLibCheck: false,
    noEmit: true
  }

  json("tsconfig.json", { compilerOptions, include: ["*.mts"] })
  const tsc = join(cwd, "node_modules/.bin/tsc")

  if (adapters) {
    run("application", tsc, ["-p", "tsconfig.json", "--skipLibCheck"])
  }

  for (const runtime of ["node", "bun"]) {
    const args = runtime === "bun" ? ["--no-env-file", "--no-install"] : []
    run(`${runtime}-imports`, runtime, [...args, "Inert.mjs", suite])

    for (const file of fs.readdirSync(cwd).filter((name) => name.endsWith(".mts"))) {
      run(`${runtime}-${file}`, runtime, [...args, file])
    }
  }

  run("declarations", tsc, ["-p", "tsconfig.json"])

  if (suite === "public") {
    execFileSync(process.execPath, [join(root, "tests/qualification/observability/Run.ts")], {
      cwd: root,
      env: {
        PATH: process.env["PATH"],
        TMPDIR: cwd,
        OBS_PACKED: "1",
        OBS_CONSUMER_ROOT: cwd,
        OBS_OUTPUT: join(fixture.evidence, "observability")
      },
      timeout: 130_000,
      stdio: "inherit"
    })
  }

  if (suite !== "creation-time") {
    fs.copyFileSync(join(root, "tests/qualification/api/Negative.mts.txt"), join(cwd, "Negative.mts"))
    const output = run("negative", tsc, ["-p", "tsconfig.json", "--pretty", "false"], 1)
    const diagnostics = [...output.matchAll(/^(.+?)\((\d+),\d+\): error (TS\d+):/gm)]

    const expected = read("Negative.mts")
      .split("\n")
      .flatMap((line, i) => {
        const code = line.match(/\/\/ reject (TS\d+)$/)?.[1]

        return code ? [["Negative.mts", String(i + 1), code]] : []
      })

    assert(expected.length > 0)

    assert.deepEqual(
      diagnostics.map((match) => match.slice(1)),
      expected
    )
  }

  assert.deepEqual(candidate(), artifact)
  json("receipt.json", { suite, artifact, pins, compilerOptions, runtimes: ["node", "bun"] })
  console.log(`Installed ${suite} PASS: ${fixture.evidence}`)
}
