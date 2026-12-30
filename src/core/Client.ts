import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import type * as Codec from "./Codec.ts"
import { Invalid } from "./Errors.ts"
import type * as Store from "./Store.ts"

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

  yield* Effect.when(
    Effect.failSync(() => new Invalid({ field: "catalog" })),
    Effect.succeed(!client.contracts.has(job))
  )

  return client
})
