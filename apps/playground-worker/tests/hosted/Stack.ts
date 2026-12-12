import * as Cloudflare from "@alchemy.run/cloudflare"
import { CloudflareEnvironment } from "@alchemy.run/cloudflare/CloudflareEnvironment"
import * as Alchemy from "alchemy"
import { Stage } from "alchemy/Stage"
import { Config, Effect } from "effect"
import Probe from "./Probe.js"
import * as Target from "./Target.js"

export default Alchemy.Stack(
  Target.stack,
  { providers: Cloudflare.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    const stage = yield* Stage
    const run = yield* Config.String("HOSTED_RUN")

    if (!/^ej-qa-[a-f0-9]{24}$/.test(stage) || stage !== run) {
      return yield* Effect.die("Invalid qualification stage")
    }

    const environment = yield* CloudflareEnvironment.current

    if (environment.accountId !== Target.account) {
      return yield* Effect.die("Unexpected qualification account")
    }

    yield* Probe
    // Deploy only the checked client bytes from the static Astro provider.
    const directory = yield* Config.String("HOSTED_ASSETS")

    yield* Cloudflare.Worker("Docs", {
      name: `${stage}-docs`,
      tags: [stage],
      workersDev: { enabled: true, previewsEnabled: false },
      compatibility: { date: "2026-10-13", flags: ["nodejs_compat"] },
      assets: {
        directory,
        htmlHandling: "drop-trailing-slash",
        notFoundHandling: "404-page"
      }
    })
  })
)
