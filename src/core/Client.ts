import { Context, Effect } from "effect"
import type * as Codec from "./Codec.js"
import { Invalid } from "./Errors.js"
import type * as Store from "./Store.js"

export class Client extends Context.Service<
  Client,
  {
    readonly storage: Store.Service
    readonly mode: Store.Mode
    readonly contracts: ReadonlySet<Codec.Contract>
  }
>()("effect-jobs/Client") {}

export const access = Effect.fnUntraced(function* (job: Codec.Contract) {
  const client = yield* Client

  if (!client.contracts.has(job)) {
    return yield* new Invalid({ field: "catalog" })
  }

  return client
})
