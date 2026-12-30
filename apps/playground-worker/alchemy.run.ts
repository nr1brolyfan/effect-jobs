import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Alchemy from "alchemy"
import { defaultProviderMode } from "alchemy/ProviderMode"
import { Stage } from "alchemy/Stage"
import * as Effect from "effect/Effect"
import Dashboard from "./edge/Worker.ts"

export default Alchemy.Stack(
  "EffectJobsEdgeDemo",
  { providers: Cloudflare.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    const mode = yield* defaultProviderMode
    const stage = yield* Stage

    yield* Effect.die("Demo hosting requires --stage production").pipe(
      Effect.when(Effect.succeed(mode !== "local" && stage !== "production"))
    )

    const worker = yield* Dashboard

    return { url: worker.url }
  })
)
