import { writeFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
// The same source provider used by Website.Astro. Node is required by
// the existing StyleX media-query parser; no cloud access or deployment occurs.
import source from "@alchemy.run/frontend-frameworks/astro/source"
import { NodeRuntime } from "@effect/platform-node"
import { PlatformServices } from "alchemy/Util/PlatformServices"
import * as Console from "effect/Console"
import * as Effect from "effect/Effect"
import * as Record from "effect/Record"
import * as Schema from "effect/Schema"
import { assert } from "vitest"

const rootDir = fileURLToPath(new URL("../", import.meta.url))

// oxlint-disable-next-line effecttsgo/unstable-api-usage -- This standalone Node command owns the Astro build process and its exit status.
NodeRuntime.runMain(
  Effect.gen(function* () {
    const output = yield* Effect.gen(function* () {
      const provider = yield* source.make(
        {
          astro: { output: "static", outDir: "./dist/hosting" },
          sessionKVBindingName: false,
          prerenderEnvironment: "node"
        },
        { rootDir }
      )

      return yield* provider.build({
        id: "Docs",
        fqn: "Docs",
        entry: { kind: "external" },
        extraOptions: undefined,
        selfUrl: undefined,
        workerName: "effect-jobs-docs-production",
        compatibility: { date: "2026-10-13", flags: ["nodejs_compat"] },
        stack: { name: "EffectJobsDocs", stage: "production" },
        env: undefined,
        assets: { htmlHandling: "drop-trailing-slash", notFoundHandling: "404-page" }
      })
    }).pipe(Effect.provide(PlatformServices))

    assert.strictEqual(output.bundle, undefined, "Static docs must upload no runtime")
    assert.ok(output.assets)
    assert.ok(Record.keys(output.assets.manifest).includes("/index.html"))

    const json = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown, { space: 2 }))({
      provider: "@alchemy.run/frontend-frameworks/astro/source@2.0.0-beta.88",
      runtime: process.version,
      assetsOnly: true,
      directory: output.assets.directory,
      assets: output.assets.manifest,
      hash: output.hash
    })

    yield* Effect.promise(() =>
      writeFile(new URL("../dist/hosting-build.json", import.meta.url), json + "\n")
    )

    yield* Console.log("PASS: native Astro build contains assets only; no uploaded runtime")
  })
)
