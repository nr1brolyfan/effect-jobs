import * as Cloudflare from "@alchemy.run/cloudflare"
import * as JobsAlchemy from "effect-jobs/alchemy"
import * as Config from "effect/Config"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Billing from "./Billing.ts"
import { connection } from "./Database.ts"
import { handleIssue } from "./Issue.ts"

class BillingCoordinator extends Cloudflare.DurableObject<BillingCoordinator>()(
  "BillingCoordinator",
  Effect.gen(function* () {
    const database = yield* connection
    const provider = yield* Config.String("EXAMPLE_PROVIDER_URL")
    const url = new URL(provider)

    yield* Effect.when(
      Effect.die("This development worker requires a loopback recipient"),
      Effect.succeed(
        url.protocol !== "http:" || url.hostname !== "127.0.0.1" || url.username !== "" || url.password !== ""
      )
    )

    const worker = Billing.worker(provider).pipe(Layer.provide(database))

    return Effect.gen(function* () {
      const coordinator = yield* JobsAlchemy.coordinator("billing", worker, {
        limit: 4,
        budget: "10 seconds",
        repairInterval: "3 seconds",
        cooldown: "100 millis"
      })

      const prearm = () => coordinator.arm

      const wake = () => coordinator.wake

      return {
        prearm,
        wake
      }
    }).pipe(Effect.provide(Cloudflare.DurableObjectCallbacks), Effect.orDie)
  }).pipe(Effect.orDie)
) {}

export default Cloudflare.Worker(
  "InvoiceApplication",
  { main: import.meta.url, compatibility: { date: "2026-10-01" }, dev: { host: "127.0.0.1", port: 0 } },
  Effect.gen(function* () {
    const coordinators = yield* BillingCoordinator
    const database = yield* connection
    const producer = Billing.producer.pipe(Layer.provideMerge(database))

    return {
      fetch: handleIssue(
        () => coordinators.getByName("billing"),
        (tenant, input, record) =>
          Billing.issue(tenant, input, record).pipe(
            Effect.provide(producer, { local: true }),
            Effect.timeout("5 seconds")
          )
      )
    }
  })
)
