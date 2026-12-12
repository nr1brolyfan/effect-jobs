import * as Alchemy from "alchemy"
import * as Cloudflare from "@alchemy.run/cloudflare"
import { CloudflareEnvironment } from "@alchemy.run/cloudflare/CloudflareEnvironment"
import { Config, Effect, Schema, SchemaIssue } from "effect"
import { Stage } from "alchemy/Stage"

// Alchemy Stack accepts ConfigError and the CLI renders it as a user-facing error.
const admissionError = (message: string) =>
  new Config.ConfigError(
    new Schema.SchemaError(new SchemaIssue.InvalidValue({ message }))
  )

export default Alchemy.Stack(
  "EffectJobsDocs",
  { providers: Cloudflare.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    const stage = yield* Stage
    if (stage !== "production") {
      return yield* Effect.fail(
        admissionError("Docs hosting requires --stage production")
      )
    }
    const environment = yield* CloudflareEnvironment.current
    if (environment.accountId !== "86b3069c45014c13f4729d416b292bcb") {
      return yield* Effect.fail(admissionError("Unexpected Cloudflare account for docs"))
    }
    const site = yield* Cloudflare.Website.Astro("Docs", {
      name: "effect-jobs-docs-production",
      rootDir: ".",
      astro: { output: "static", outDir: "./dist/hosting" },
      prerenderEnvironment: "node",
      sessionKVBindingName: false,
      compatibility: { date: "2026-10-13" },
      domain: "effect-jobs.dev",
      workersDev: { enabled: false, previewsEnabled: false },
      assets: { htmlHandling: "drop-trailing-slash", notFoundHandling: "404-page" }
    })
    return { url: site.url }
  })
)
