import { execFileSync, spawnSync } from "node:child_process"
import * as fs from "node:fs"
import { createRequire } from "node:module"
import { basename, join, relative } from "node:path"
import * as Array from "effect/Array"
import * as Boolean from "effect/Boolean"
import * as Config from "effect/Config"
import * as Console from "effect/Console"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Record from "effect/Record"
import * as Schema from "effect/Schema"
import * as Str from "effect/String"
import { assert } from "vitest"
import manifest from "../package.json" with { type: "json" }
import * as Snapshot from "../tests/qualification/DrizzleSnapshot.ts"
import strict from "../tsconfig.strict.json" with { type: "json" }
import { scopedConsumer } from "./InstalledConsumer.ts"
import { readCandidate, decodeJson, encodeJson, modules, root } from "./Release.ts"

const decodeLock = Schema.decodeEffect(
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

export const qualify = (suite: "public" | "public-api" | "creation-time") =>
  // oxlint-disable-next-line effect-jobs/no-run-effect -- Run the synchronous release CLI and propagate failures to Node.
  Effect.runSync(
    Effect.gen(function* () {
      const PATH = Option.getOrUndefined(yield* Config.option(Config.String("PATH")))
      const artifact = yield* readCandidate()

      execFileSync(process.execPath, [join(root, "scripts/check-release.ts")], {
        stdio: "inherit",
        timeout: 120_000
      })

      const fixture = yield* scopedConsumer(suite)
      const cwd = fixture.directory

      const json = (file: string, value: unknown) =>
        Effect.map(encodeJson(value), (text) => fs.writeFileSync(join(cwd, file), text + "\n"))

      const read = (file: string) => fs.readFileSync(join(cwd, file), "utf8")

      const decodeVersion = Schema.decodeEffect(
        Schema.fromJsonString(Schema.Struct({ version: Schema.String }))
      )

      const run = (name: string, command: string, args: string[], expected = 0) => {
        const result = spawnSync(command, args, {
          cwd,
          env: { PATH, HOME: cwd, TMPDIR: cwd, CI: "true", BUN_CONFIG_NO_INSTALL: "1" },
          encoding: "utf8",
          timeout: 180_000,
          maxBuffer: 8 * 1024 * 1024
        })

        const output = Array.join([result.stdout, result.stderr], "")
        fs.writeFileSync(join(cwd, `${name}.log`), output)
        assert.isUndefined(result.error)
        assert.strictEqual(result.status, expected, `See ${fixture.evidence}/${name}.log`)

        return output
      }

      const adapters = suite === "public-api"

      const pins = {
        effect: Snapshot.effectVersion,
        chai: manifest.devDependencies.chai,
        "@types/chai": manifest.devDependencies["@types/chai"],
        typescript: "7.0.2",
        "@types/node": "26.4.1",
        ...Boolean.match(adapters, {
          onTrue: () => ({
            alchemy: manifest.peerDependencies.alchemy,
            "drizzle-orm": Snapshot.drizzleSource,
            // Alchemy's public declarations reference both modules.
            "@types/react": "19.3.0",
            "@effect/platform-node": Snapshot.effectVersion
          }),
          onFalse: () => ({})
        })
      }

      yield* json("package.json", {
        private: true,
        type: "module",
        dependencies: { ...pins, "effect-jobs": `file:${artifact.archive}` }
      })

      const flags = ["--strict-peer-deps", "--ignore-scripts", "--no-audit", "--no-fund"]
      run("install", "npm", ["install", ...flags])
      const lock = read("package-lock.json")
      const { packages } = yield* decodeLock(lock)
      const installed = packages["node_modules/effect-jobs"]
      assert(installed)
      assert.strictEqual(installed.resolved, `file:${relative(cwd, artifact.archive)}`)
      assert.strictEqual(installed.integrity, artifact.integrity)
      Snapshot.verifyDriverIsolation(cwd, adapters)

      Boolean.match(adapters, {
        onTrue: () => {
          Snapshot.checkInstalledGraph(cwd, { alchemy: manifest.peerDependencies.alchemy })
        },
        onFalse: () => {
          assert(!Array.some(Record.keys(packages), Str.endsWith("node_modules/alchemy")))
        }
      })

      run("frozen", "npm", ["ci", ...flags])
      assert.strictEqual(read("package-lock.json"), lock)
      run("tree", "npm", ["ls", "--all"])
      const packageDir = join(cwd, "node_modules/effect-jobs")
      assert.deepEqual(yield* decodeJson(read("node_modules/effect-jobs/package.json")), manifest)
      const caller = createRequire(join(cwd, "Consumer.mts"))

      Array.forEach(modules, (entry) => {
        const file = join(packageDir, entry.import)
        assert.strictEqual(createRequire(file).resolve("effect"), caller.resolve("effect"))
      })

      const expectedVersions: Readonly<Record<string, string>> = { ...pins, "effect-jobs": manifest.version }

      yield* Effect.forEach(
        Record.toEntries(expectedVersions),
        Effect.fnUntraced(function* ([name, pin]) {
          const path = `node_modules/${name}`

          assert.deepEqual(Array.filter(Record.keys(packages), Str.endsWith(path)), [path])

          const locked = packages[path]
          assert(locked)

          assert.strictEqual(
            locked.version,
            Boolean.match(name === "drizzle-orm", {
              onTrue: () => Snapshot.drizzleVersion,
              onFalse: () => pin
            })
          )

          assert.strictEqual((yield* decodeVersion(read(`${path}/package.json`))).version, locked.version)
        })
      )

      const copy = (path: string) =>
        fs.copyFileSync(join(root, "tests/qualification", path), join(cwd, basename(path)))

      copy("release/Inert.mts")
      copy("creation-time/Clock.mts")

      yield* Effect.when(
        Effect.sync(() => {
          copy("release/Consumer.mts")
        }),
        Effect.succeed(suite !== "creation-time")
      )

      yield* Effect.when(
        Effect.sync(() => {
          copy("api/Adapters.mts")
        }),
        Effect.succeed(adapters)
      )

      const compilerOptions = {
        ...strict.compilerOptions,
        target: "ES2022",
        module: "NodeNext",
        moduleResolution: "NodeNext",
        types: ["node"],
        skipLibCheck: false,
        noEmit: true
      }

      yield* json("tsconfig.json", { compilerOptions, include: ["*.mts"] })
      const tsc = join(cwd, "node_modules/.bin/tsc")

      yield* Effect.when(
        Effect.sync(() => {
          run("application", tsc, ["-p", "tsconfig.json", "--skipLibCheck"])
        }),
        Effect.succeed(adapters)
      )

      Array.forEach(["node", "bun"], (runtime) => {
        const args = Boolean.match(runtime === "bun", {
          onTrue: () => ["--no-env-file", "--no-install"],
          onFalse: () => []
        })

        run(`${runtime}-imports`, runtime, [...args, "Inert.mts", suite])

        const files = Array.filter(
          fs.readdirSync(cwd),
          (name) => Str.endsWith(name, ".mts") && name !== "Inert.mts"
        )

        Array.forEach(files, (file) => {
          run(`${runtime}-${file}`, runtime, [...args, file])
        })
      })

      run("declarations", tsc, ["-p", "tsconfig.json"])

      yield* Effect.when(
        Effect.sync(() => {
          execFileSync(process.execPath, [join(root, "tests/qualification/observability/Run.ts")], {
            cwd: root,
            env: {
              PATH,
              TMPDIR: cwd,
              OBS_PACKED: "1",
              OBS_CONSUMER_ROOT: cwd,
              OBS_OUTPUT: join(fixture.evidence, "observability")
            },
            timeout: 130_000,
            stdio: "inherit"
          })
        }),
        Effect.succeed(suite === "public")
      )

      yield* Effect.when(
        Effect.sync(() => {
          fs.copyFileSync(join(root, "tests/qualification/api/Negative.mts.txt"), join(cwd, "Negative.mts"))
          const output = run("negative", tsc, ["-p", "tsconfig.json", "--pretty", "false"], 1)
          const diagnostics = [...Str.matchAll(output, /^(.+?)\((\d+),\d+\): error (TS\d+):/gm)]

          const expected = Array.flatMap(Str.split(read("Negative.mts"), "\n"), (line, i) =>
            Option.match(Str.match(line, /\/\/ reject (TS\d+)$/), {
              onNone: () => [],
              onSome: (match) => [["Negative.mts", String(i + 1), match[1]]]
            })
          )

          assert(expected.length > 0)

          assert.deepEqual(
            Array.map(diagnostics, (match) => Array.drop(match, 1)),
            expected
          )
        }),
        Effect.succeed(suite !== "creation-time")
      )

      assert.deepEqual(yield* readCandidate(), artifact)
      yield* json("receipt.json", { suite, artifact, pins, compilerOptions, runtimes: ["node", "bun"] })
      yield* Console.log(`Installed ${suite} PASS: ${fixture.evidence}`)
    }).pipe(Effect.scoped)
  )
