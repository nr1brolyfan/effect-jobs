import { once } from "node:events"
import { notInArray } from "drizzle-orm"
import * as Pg from "drizzle-orm/postgres/effect"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import { runs } from "../../../src/drizzle/PostgresTables.ts"
import { Job, Jobs, Retry } from "../../../src/index.ts"
import * as Postgres from "../../../src/Postgres.ts"
import {
  bulk,
  Deliver,
  gate,
  ledger,
  probes,
  requests,
  retries,
  slots,
  StressFailure,
  submissions,
  waitFor
} from "./Scenario.ts"

const config = Schema.Struct({
  url: Schema.String.check(Schema.isPattern(/^postgres:\/\/postgres:[0-9a-f-]+@127\.0\.0\.1:\d+\/postgres$/)),
  worker: Schema.String,
  restart: Schema.Boolean
})

const main = Effect.gen(function* () {
  const message: unknown = (yield* Effect.promise(() => once(process, "message")))[0]

  const { url, worker, restart } = yield* Schema.decodeUnknownEffect(config)(message).pipe(
    Effect.mapError(() => new StressFailure({ message: "Invalid worker configuration" }))
  )

  const connection = () => Pg.DrizzlePostgresClient.layer({ url: Redacted.make(url), maxConnections: 2 })
  const db = yield* Effect.provide(Pg.makeWithDefaults(), yield* Layer.build(connection()))
  const provider = yield* Effect.provide(Pg.makeWithDefaults(), yield* Layer.build(connection()))

  const handler = Deliver.handle(
    Effect.fnUntraced(function* (key) {
      const { id: run, attempt } = yield* Job.Current

      yield* Effect.failSync(() => new Job.Transient({})).pipe(
        Effect.when(Effect.succeed(retries.includes(key) && attempt === 1))
      )

      yield* provider
        .transaction((tx) =>
          Effect.gen(function* () {
            yield* tx.insert(requests).values({ key, run, attempt, worker })
            yield* tx.insert(ledger).values({ key }).onConflictDoNothing()
          })
        )
        .pipe(Effect.orDie)

      // Keep heartbeats running until every replacement has committed its repeated request.
      yield* gate(provider, "settle").pipe(Effect.when(Effect.succeed(probes.includes(key))), Effect.orDie)

      return key
    }),
    { retry: Retry.fixed({ attempts: 2, delay: 25 }), retention: { success: 0 } }
  )

  const services = Layer.merge(
    Jobs.client(Deliver),
    Jobs.worker(handler, { id: worker, capacity: 1, lease: 4000 })
  ).pipe(Layer.provide(Postgres.layer(db)))

  const submit = (batch: ReadonlyArray<string>) =>
    Effect.forEach(
      batch,
      (key) =>
        Effect.gen(function* () {
          const run = yield* Jobs.transaction(Deliver.submit(key, { key }))
          yield* db.insert(submissions).values({ worker, key, run: run.id, outcome: run.submission })
        }),
      { discard: true }
    )

  yield* Effect.gen(function* () {
    yield* Effect.gen(function* () {
      yield* submit(probes)
      yield* waitFor("probe submissions", db.select().from(submissions), probes.length * slots.length)
    }).pipe(Effect.when(Effect.succeed(!restart)))

    // One claim per process, including replacements polling for lease expiry.
    yield* Jobs.drain({ limit: 1 }).pipe(
      Effect.repeat({ until: (report) => report.started === 1, schedule: Schedule.spaced(50) })
    )

    yield* submit(bulk)
    yield* gate(db, "drain")

    yield* Jobs.drain({ limit: 8 }).pipe(
      Effect.andThen(
        db
          .select({ id: runs.id })
          .from(runs)
          .where(notInArray(runs.state, ["Succeeded", "Cancelled", "Failed", "Defected", "Expired"]))
          .limit(1)
      ),
      Effect.repeat({ until: (remaining) => remaining.length === 0, schedule: Schedule.spaced(40) })
    )
  }).pipe(Effect.provide(services))
})

// oxlint-disable-next-line effect-jobs/no-run-effect -- Standalone Node worker entry point.
const completion = Effect.runPromise(main.pipe(Effect.timeout("90 seconds"), Effect.scoped))

// oxlint-disable-next-line effect-jobs/no-await -- Close both pools before reporting process exit.
await completion
