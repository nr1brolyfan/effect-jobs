import { Context, Effect, Layer, Option, Schema, Stream } from "effect"
import * as Catalog from "./Catalog.js"
import { Client } from "./Client.js"
import * as Codec from "./Codec.js"
import { Invalid } from "./Errors.js"
import * as Model from "./Model.js"
import * as Policy from "./Policy.js"
import { type Mode, Store } from "./Store.js"

export { make, add, type Group, type Installation } from "./Catalog.js"
export { Client } from "./Client.js"
export { Store } from "./Store.js"
export { Worker, worker, drain, run, type WorkerOptions, type DrainOptions, type Report } from "./Worker.js"
export * from "./Errors.js"

export interface ClientOptions {
  readonly mode?: Mode
}

export const client = <J extends Codec.Contract>(
  catalog: Catalog.Group<J> | J,
  options: ClientOptions = {}
) =>
  Layer.effect(
    Client,
    Effect.gen(function* () {
      const storage = yield* Store
      const jobs = Catalog.isGroup(catalog) ? catalog.jobs : [catalog]
      const mode = options.mode ?? storage.defaultMode

      if (mode !== "joined" && mode !== "standalone") {
        return yield* new Invalid({ field: "mode" })
      }

      if (Catalog.isGroup(catalog)) {
        yield* catalog.validate
      }

      yield* Effect.forEach(jobs, Codec.validate, { discard: true })

      return Client.of({ storage, mode, contracts: new Set(jobs) })
    })
  )

/** Establish the configured application's transaction and require joined production inside it. */
export const transaction = <A, E, R>(body: Effect.Effect<A, E, R>) =>
  Effect.flatMap(Client, (client) =>
    client.storage.transaction(Effect.provideService(body, Client, { ...client, mode: "joined" }))
  )

const makeAdmin = Effect.gen(function* () {
  const storage = yield* Store

  const queue = Effect.fnUntraced(function* (name: string, paused: boolean) {
    if (!Schema.is(Policy.Name)(name)) {
      return yield* new Invalid({ field: "queue" })
    }

    yield* storage.pauseQueue(name, paused)
  })

  return {
    pause: (name: string) => queue(name, true),
    resume: (name: string) => queue(name, false),
    cancel: (run: Model.Address) => storage.change(run, Model.Command.Cancel()),
    retry: (run: Model.Address) => storage.change(run, Model.Command.Retry({ failedChildren: false })),
    runs: (filter: Model.Filter = {}) =>
      Stream.paginate(
        0,
        Effect.fnUntraced(function* (after) {
          const page = yield* storage.list(filter, after)

          return [page.items, Option.fromNullishOr(page.next)] as const
        })
      ),
    cleanup: Effect.fnUntraced(function* (limit: number) {
      if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
        return yield* new Invalid({ field: "limit" })
      }

      return yield* storage.cleanup(limit)
    })
  }
})

/** Install only for callers with permission to administer the entire storage namespace. */
export class Admin extends Context.Service<Admin, Effect.Success<typeof makeAdmin>>()("effect-jobs/Admin") {
  static readonly layer = Layer.effect(Admin, makeAdmin)
}
