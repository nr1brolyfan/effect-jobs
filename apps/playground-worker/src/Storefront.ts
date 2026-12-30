import type { Scenario } from "@effect-jobs/playground-contracts/Dashboard"
import { catalog, Charge, Email, Export } from "@effect-jobs/playground-contracts/Jobs"
import { Job, Jobs, Retry, Trigger } from "effect-jobs"
import * as Array from "effect/Array"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Match from "effect/Match"

const retention = { success: "10 minutes", failure: "10 minutes" } as const

const handlers = catalog.handlers(
  Email.handle(
    Effect.fnUntraced(function* () {
      const current = yield* Job.Current

      yield* Effect.fail(new Job.Transient({})).pipe(Effect.when(Effect.succeed(current.attempt === 1)))

      return "Delivered" as const
    }),
    { retry: Retry.fixed({ attempts: 2, delay: "5 seconds" }), retention }
  ),
  Charge.handle(
    Effect.fnUntraced(function* () {
      const current = yield* Job.Current

      // The synthetic provider accepts a linked manual retry after recovery.
      const run = yield* Charge.run(current.id).status.pipe(
        Effect.catchTags({
          NotFound: () => Effect.die("Missing active run")
        })
      )

      yield* Effect.fail("Declined" as const).pipe(Effect.when(Effect.succeed(run.previousId === null)))
    }),
    { retention }
  ),
  Export.handle(
    Effect.fnUntraced(function* () {
      const current = yield* Job.Current

      yield* Effect.forEach(
        Array.range(1, 4),
        Effect.fnUntraced(function* (completed: number) {
          yield* Effect.sleep("750 millis")
          yield* current.checkCancellation
          yield* current.progress({ completed, total: 4 })
        }),
        { discard: true }
      )

      return 4
    }),
    { concurrency: 2, retention }
  )
)

const client = Jobs.client(catalog)
export const services = Layer.merge(client, Jobs.Admin.layer)
export const privateWorker = Jobs.worker(handlers, { capacity: 3, pollInterval: "500 millis" }).pipe(
  Layer.provide(client)
)

// Only the public installation generates automatic traffic. Cleanup operates
// on this synthetic namespace alone. Private receipts live for the session.
const sweep = Job.make("demo.sweep")
export const demoWorker = Jobs.worker(
  handlers,
  sweep.handle(
    Effect.fnUntraced(function* () {
      const admin = yield* Jobs.Admin
      yield* admin.cleanup({ limit: 150 })
    }),
    { retention }
  ),
  Trigger.make("receipts", { job: Email, every: "30 seconds", input: { order: "sample" } }),
  Trigger.make("charges", { job: Charge, every: "45 seconds", input: { order: "sample" } }),
  Trigger.make("exports", { job: Export, every: "20 seconds", input: { order: "sample" } }),
  Trigger.make("retention", { job: sweep, every: "1 minute" }),
  { capacity: 2 }
).pipe(Layer.provide(services))

export const submit = (scenario: Scenario, key: string) => {
  const input = { order: key }

  return Match.value(scenario).pipe(
    Match.when("Email", () => Email.submit(input, { key }).pipe(Effect.map((run) => run.id))),
    Match.when("Charge", () => Charge.submit(input, { key }).pipe(Effect.map((run) => run.id))),
    Match.when("Export", () => Export.submit(input, { key }).pipe(Effect.map((run) => run.id))),
    Match.when("Scheduled", () =>
      Export.submit(input, { key, delay: "1 minute" }).pipe(Effect.map((run) => run.id))
    ),
    Match.exhaustive
  )
}

export const seed = Jobs.transaction(
  Effect.gen(function* () {
    yield* submit("Email", "welcome")
    yield* submit("Charge", "declined")
    yield* submit("Scheduled", "monthly")
  })
)
