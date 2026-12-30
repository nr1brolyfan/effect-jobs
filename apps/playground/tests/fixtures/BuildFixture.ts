import { createHash } from "node:crypto"
import { readFile, mkdir, writeFile } from "node:fs/promises"
import { resolve, basename } from "node:path"
import * as Arr from "effect/Array"
import * as Bool from "effect/Boolean"
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as Str from "effect/String"
import { build } from "vite"

const playground = resolve(import.meta.dirname, "../..")

// These are tool boundaries, resolved through their declared owning workspaces.
// No Babel mirror, Bun transpiler, nested node_modules path, or source copy.
const compileFixture = Effect.fnUntraced(function* (entry: string, directory: string) {
  yield* Effect.promise(() =>
    build({
      root: playground,
      configFile: resolve(playground, "vite.config.ts"),
      mode: "fixtures",
      resolve: { dedupe: ["react", "react-dom"] },
      plugins: [
        {
          name: "fixture-check-stylex-extraction",
          enforce: "post",
          transform(code, id) {
            Bool.match(
              Str.startsWith(id, playground + "/src/") && /\bstylex\.(?:create|defineVars)\s*\(/.test(code),
              { onTrue: () => this.error(`Uncompiled StyleX declaration in ${id}`), onFalse: () => undefined }
            )
          }
        },
        {
          name: "fixture-workspace-dependencies",
          resolveId(id) {
            return Bool.match(
              Arr.some(
                ["@effect/atom-react", "@base-ui/react", "@effect-jobs/playground-contracts", "effect-jobs"],
                (name) => id === name || Str.startsWith(id, name + "/")
              ),
              {
                onTrue: () =>
                  this.resolve(id, resolve(playground, "src/Client.ts"), {
                    skipSelf: true
                  }),
                onFalse: () => null
              }
            )
          }
        }
      ],
      build: {
        outDir: directory,
        lib: {
          entry: resolve(entry),
          formats: ["es"],
          fileName: "Fixture",
          cssFileName: "Jobs"
        },
        rolldownOptions: { output: { entryFileNames: "Fixture.js" } }
      }
    })
  )

  const read = (file: string) => Effect.promise(() => readFile(file))
  const script = yield* read(resolve(directory, "Fixture.js"))
  const css = yield* read(resolve(directory, "Jobs.css"))
  const evidence = resolve(process.cwd(), ".toolchain/test-modernization/artifacts")
  yield* Effect.promise(() => mkdir(evidence, { recursive: true }))
  const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex")

  const encode = Schema.encodeEffect(
    Schema.fromJsonString(Schema.Record(Schema.String, Schema.String), { space: 2 })
  )

  const json = yield* encode({
    entry,
    entrySha256: sha256(yield* read(resolve(entry))),
    configSha256: sha256(yield* read(resolve(playground, "vite.config.ts"))),
    lockSha256: sha256(yield* read(resolve(playground, "../../bun.lock"))),
    scriptSha256: sha256(script),
    cssSha256: sha256(css)
  })

  yield* Effect.promise(() => writeFile(resolve(evidence, basename(entry) + ".json"), json + "\n"))

  return { script, css }
})

class MissingFixtureArguments extends Data.TaggedError("MissingFixtureArguments") {
  override readonly message = "Expected fixture entry and owned output directory"
}

const runFixture = (entry: string | undefined, directory: string | undefined) => {
  const args = Option.all([Option.fromUndefinedOr(entry), Option.fromUndefinedOr(directory)] as const)

  const program = Effect.fromOption(args, () => new MissingFixtureArguments()).pipe(
    Effect.flatMap(([input, output]) => compileFixture(input, output))
  )

  // oxlint-disable-next-line effect-jobs/no-run-effect -- Both the Node CLI and website fixture loader consume a Promise.
  return Effect.runPromise(program)
}

export const buildFixture = (entry: string, directory: string) => runFixture(entry, directory)

// oxlint-disable-next-line effect-jobs/no-await -- The Node CLI must finish writing evidence before module evaluation completes.
await Bool.match(process.argv[1] === import.meta.filename, {
  onTrue: () => runFixture(process.argv[2], process.argv[3]),
  onFalse: () => undefined
})
