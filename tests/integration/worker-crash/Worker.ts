import { readFileSync } from "node:fs"
import { Duration, Effect, Layer, Schema } from "effect"
import pg from "pg"
import * as Group from "../../../dist/JobGroup.js"
import * as Storage from "../../../dist/JobStorage.js"
import * as Worker from "../../../dist/JobWorker.js"
import * as Scenario from "./Scenario.ts"

const decodeConfig = Schema.decodeSync(
  Schema.fromJsonString(Schema.Struct({ connection: Scenario.Connection }))
)

const { connection } = decodeConfig(readFileSync(process.argv[2]!, "utf8"))
const hold = process.argv[3] === "hold"
const send = (message: Scenario.Message) => process.send?.(message)

const provider = new pg.Pool({
  ...connection,
  user: "crash_runtime",
  max: 1,
  connectionTimeoutMillis: 2000,
  statement_timeout: 2000,
  query_timeout: 3000
})

const resumed = new Promise<void>((resolve) => {
  process.on("message", (message) => {
    if (message === "resume") {
      resolve()
    }
  })
})

let composition: Awaited<ReturnType<typeof Scenario.makeJobs>> | undefined

try {
  composition = await Scenario.makeJobs(connection)
  const { jobs, runtime } = composition

  const store: typeof jobs.store = {
    ...jobs.store,
    claim: (request) =>
      jobs.store.claim(request).pipe(
        Effect.tap((result) =>
          Effect.sync(() => {
            if (result._tag === "Claimed") {
              send({
                type: "claimed",
                ownership: result.claim.ownership,
                snapshot: result.claim.snapshot
              })
            }
          })
        )
      )
  }

  const handler = Group.handlers(Scenario.group, (handlers) =>
    handlers.handle("delivery", (input) =>
      Effect.gen(function* () {
        // Separate committed provider ledger, outside the queue transaction. The key is
        // the business consequence, never the attempt/lease/process ID.
        yield* Effect.promise(() =>
          provider.query(
            `INSERT INTO crash_provider.effects (idempotency_key,requests)
      VALUES ($1,1) ON CONFLICT (idempotency_key) DO UPDATE SET requests=crash_provider.effects.requests+1`,
            [input.payload.consequenceId]
          )
        )

        yield* Effect.sync(() => send({ type: "effect-committed" }))

        if (hold) {
          yield* Effect.promise(() => resumed)
        }
      })
    )
  )

  const result = await runtime.runPromise(
    Worker.drain(Scenario.queue, { maxJobs: 1, recoveryLimit: 1 }).pipe(
      Effect.provide(
        Worker.layer(Scenario.api, { queues: [{ queue: Scenario.queue, concurrency: 1 }] }).pipe(
          Layer.provide(
            Layer.mergeAll(handler, Storage.layer({ store, operationResponseBudget: Duration.millis(1000) }))
          )
        )
      )
    )
  )

  send({ type: "drained", claimed: result.claimed })
} catch {
  send({ type: "failed" })
  process.exitCode = 1
} finally {
  await composition?.runtime.dispose()
  await provider.end()
  process.disconnect?.()
}
