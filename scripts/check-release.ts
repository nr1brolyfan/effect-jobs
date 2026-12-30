import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import * as Array from "effect/Array"
import * as Console from "effect/Console"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as String from "effect/String"
import { assert } from "vitest"
import manifest from "../package.json" with { type: "json" }
import { checkGraph } from "./release-imports.ts"
import { readCandidate, decodeJson, encodeJson, checkManifest, modules, root } from "./Release.ts"

// oxlint-disable-next-line effect-jobs/no-run-effect -- Run the synchronous release CLI and propagate failures to Node.
Effect.runSync(
  Effect.gen(function* () {
    checkManifest()
    const artifact = yield* readCandidate()

    const tar = (...args: string[]) =>
      execFileSync("tar", args, { timeout: 60_000, maxBuffer: 8 * 1024 * 1024 })

    const listing = (flag: string) =>
      String.split(String.trimEnd(tar(flag, artifact.archive).toString()), "\n")

    const entries = listing("-tzf")
    assert.strictEqual(new Set(entries).size, entries.length, "Duplicate archive paths")
    assert(Array.every(listing("-tvzf"), String.startsWith("-")), "Only regular files may be packed")

    const required = Array.dedupe([
      "package.json",
      ...Array.filter(manifest.files, (file) => file !== "dist")
    ])

    const sources = yield* Effect.forEach(
      entries,
      Effect.fnUntraced(function* (entry: string) {
        assert.match(
          entry,
          /^package\/(?:dist\/(?:[\w-]+\/)*[\w-]+\.(?:js|d\.ts)(?:\.map)?|(?:docs|specs)\/[\w-]+\.md|package\.json|README\.md|CHANGELOG\.md|LICENSE)$/
        )

        const filename = String.slice(entry, "package/".length)
        const packed = tar("-xOf", artifact.archive, entry)
        const dist = String.startsWith(filename, "dist/")
        assert(dist || Array.contains(required, filename), `Unexpected ${filename}`)

        yield* Effect.when(
          Effect.gen(function* () {
            assert.deepEqual(yield* decodeJson(packed.toString()), manifest)
          }),
          Effect.succeed(filename === "package.json")
        )

        assert(
          filename === "package.json" || packed.equals(readFileSync(join(root, filename))),
          `Packed byte mismatch: ${filename}`
        )

        const map = String.endsWith(filename, ".map")
        assert(!map || Array.contains(entries, String.slice(entry, 0, -4)), `Orphan map ${filename}`)

        return Option.liftPredicate(filename, () => dist && !map).pipe(
          Option.map((filename) => {
            const source = packed.toString()

            assert.notMatch(
              source,
              /effect-auth|process\.env|Bun\.env/,
              `Private dependency or environment access in ${filename}`
            )

            return { filename, source }
          })
        )
      })
    )

    assert.deepEqual(
      Array.filter(required, (file) => !Array.contains(entries, `package/${file}`)),
      [],
      "Missing package files"
    )

    const graph = checkGraph(Array.getSomes(sources), modules)
    assert.deepEqual(yield* readCandidate(), artifact)
    yield* Console.log(yield* encodeJson({ ...artifact, fileCount: entries.length, graph }))
  })
)
