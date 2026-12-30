import { Effect, Layer, Schema } from "effect"
import * as Catalog from "./Catalog.js"
import { Client } from "./Client.js"
import * as Codec from "./Codec.js"
import { Invalid } from "./Errors.js"
import { Mode, Store } from "./Store.js"
import * as Telemetry from "./Telemetry.js"

export { make, add, type Group, type Installation } from "./Catalog.js"
export { Admin } from "./Admin.js"
export { Diagnostics, DiagnosticOptions } from "./Diagnostics.js"
export { CleanupOptions, type Cleanup, type CleanupReport } from "./Cleanup.js"
export { Audit, Receipt, type Change, type Retry as RetryOptions } from "./Operation.js"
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

      if (!Schema.is(Mode)(mode)) {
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
    client.storage.transaction(
      body.pipe(Telemetry.invoke, Effect.provideService(Client, { ...client, mode: "joined" }))
    )
  ).pipe(Telemetry.observe("Jobs.transaction"))
