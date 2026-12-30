import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Alchemy from "alchemy"
import { defaultProviderMode } from "alchemy/ProviderMode"
import * as Effect from "effect/Effect"
import InvoiceApplication from "./src/Application.ts"

export default Alchemy.Stack(
  "JobsExample",
  {
    providers: Cloudflare.providers(),
    state: Alchemy.localState()
  },
  Effect.gen(function* () {
    yield* Effect.when(
      Effect.die("This example accepts development credentials and requires alchemy dev"),
      Effect.succeed((yield* defaultProviderMode) !== "local")
    )

    const application = yield* InvoiceApplication

    return {
      url: application.url,
      workerId: application.workerId,
      namespaces: application.durableObjectNamespaces
    }
  })
)
