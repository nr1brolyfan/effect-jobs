import { execFileSync } from "node:child_process"
import * as fs from "node:fs"
import { join, resolve } from "node:path"
import * as Config from "effect/Config"
import * as Console from "effect/Console"
import * as Effect from "effect/Effect"
import { assert } from "vitest"
import manifest from "../package.json" with { type: "json" }
import { checkManifest, encodeJson, filename, hashes, root } from "./Release.ts"

// oxlint-disable-next-line effect-jobs/no-run-effect -- Run the synchronous release CLI and propagate failures to Node.
Effect.runSync(
  Effect.gen(function* () {
    checkManifest()

    const directory = resolve(
      yield* Config.String("EFFECT_JOBS_ARTIFACT_DIRECTORY").pipe(
        Config.withDefault(join(root, ".toolchain/release/artifact"))
      )
    )

    fs.mkdirSync(directory, { recursive: true })
    const archive = join(directory, filename)
    assert(fs.readdirSync(directory).length === 0, "Use a fresh empty artifact directory")

    const scratch = yield* Effect.acquireRelease(
      Effect.sync(() => fs.mkdtempDisposableSync(join(directory, "pack-"))),
      (temp) => Effect.sync(() => temp.remove())
    )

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
      (yield* encodeJson({
        name: manifest.name,
        version: manifest.version,
        filename,
        ...hashes(archive)
      })) + "\n",
      { flag: "wx" }
    )

    yield* Console.log(archive)
  }).pipe(Effect.scoped)
)
