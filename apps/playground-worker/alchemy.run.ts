import * as Cloudflare from "@alchemy.run/cloudflare"
import { CloudflareEnvironment } from "@alchemy.run/cloudflare/CloudflareEnvironment"
import * as Alchemy from "alchemy"
import { defaultProviderMode } from "alchemy/ProviderMode"
import { Stage } from "alchemy/Stage"
import * as Effect from "effect/Effect"
import Dashboard from "./edge/Worker.ts"

export default Alchemy.Stack(
  "EffectJobsEdgeDemo",
  { providers: Cloudflare.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    yield* Effect.gen(function* () {
      const account = yield* CloudflareEnvironment.current

      const stage = yield* Stage

      yield* Effect.die("Unexpected demo target").pipe(
        Effect.when(
          Effect.succeed(stage !== "production" || account.accountId !== "86b3069c45014c13f4729d416b292bcb")
        )
      )
    }).pipe(Effect.when(Effect.map(defaultProviderMode, (mode) => mode !== "local")))

    const worker = yield* Dashboard

    return { url: worker.url }
  })
)
