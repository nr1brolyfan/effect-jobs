import * as Cloudflare from "@alchemy.run/cloudflare"
import { CloudflareEnvironment } from "@alchemy.run/cloudflare/CloudflareEnvironment"
import * as Alchemy from "alchemy"
import { Stage } from "alchemy/Stage"
import { Effect } from "effect"
import { hostname } from "../hosting/Target.js"

export default Alchemy.Stack(
  "EffectJobsEdgeDemo",
  { providers: Cloudflare.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    const account = yield* CloudflareEnvironment.current
    const stage = yield* Stage

    if (stage !== "production" || account.accountId !== "86b3069c45014c13f4729d416b292bcb") {
      return yield* Effect.die("Unexpected demo target")
    }

    yield* Cloudflare.Worker("Dashboard", {
      name: "effect-jobs-demo-production",
      main: "./Worker.ts",
      compatibility: { date: "2026-10-01", flags: ["nodejs_compat"] },
      domain: hostname,
      workersDev: { enabled: false, previewsEnabled: false },
      assets: { directory: "../../playground/dist", runWorkerFirst: true },
      env: { DEMO: Cloudflare.DurableObject("Demo", { storage: "sqlite" }) }
    })

    return { url: `https://${hostname}/demo` }
  })
)
