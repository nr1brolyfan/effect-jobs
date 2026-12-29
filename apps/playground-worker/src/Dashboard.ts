import {
  type Command,
  type Launch,
  matches,
  type Snapshot
} from "@effect-jobs/playground-contracts/Dashboard"
import { eq } from "drizzle-orm"
import { Effect, Match, Schema, Stream } from "effect"
import { Jobs, Run } from "effect-jobs"
import type * as Sqlite from "effect-jobs/sqlite"
import { launches } from "./persistence/Setup.js"
import { submit } from "./Storefront.js"

// The caller selects an isolated database before providing Jobs.Admin.
export const read = Effect.fnUntraced(function* (sandbox: string | null, id?: string) {
  const admin = yield* Jobs.Admin
  const runs = yield* Stream.runCollect(admin.runs().pipe(Stream.take(200)))

  const detail =
    id && runs.some((run) => run.id === id)
      ? {
          id,
          events: yield* Stream.runCollect(admin.events(id)),
          history: yield* Stream.runCollect(admin.history(id))
        }
      : null

  return { sandbox, runs, detail } satisfies Snapshot
})

export const launched = Effect.fnUntraced(function* (db: Sqlite.Database, request: Launch) {
  const [existing] = yield* db.select().from(launches).where(eq(launches.key, request.key))

  if (existing) {
    if (existing.scenario !== request.scenario) {
      return yield* new Jobs.Conflict({ reason: "key" })
    }

    return yield* Schema.decodeEffect(Run.Id)(existing.run).pipe(
      Effect.mapError(() => new Jobs.StorageError({ operation: "decode", outcome: "NotCommitted" }))
    )
  }

  return undefined
})

export const launch = (db: Sqlite.Database, request: Launch) =>
  Jobs.transaction(
    Effect.gen(function* () {
      const prior = yield* launched(db, request)

      if (prior) {
        return prior
      }

      const run = yield* submit(request.scenario, request.key)
      yield* db.insert(launches).values({ key: request.key, scenario: request.scenario, run })

      return run
    })
  )

export const receipt = Effect.fnUntraced(function* (command: Command) {
  const admin = yield* Jobs.Admin
  const evidence = yield* admin.receipt(command.key)

  if (evidence && !matches(command, evidence)) {
    return yield* new Jobs.Conflict({ reason: "key" })
  }

  return evidence
})

export const operate = Effect.fnUntraced(function* (command: Command) {
  const admin = yield* Jobs.Admin

  const options = {
    actor: `operator:${command.sandbox}`,
    reason: command.reason,
    revision: command.revision,
    key: command.key
  }

  // Recorded refusals are durable too. Never infer acceptance from the current run.
  yield* Match.value(command.action).pipe(
    Match.when("Pause", () => admin.pauseRun(command.target, options)),
    Match.when("Resume", () => admin.resumeRun(command.target, options)),
    Match.when("Cancel", () => admin.cancel(command.target, options)),
    Match.when("Retry", () => admin.retry(command.target, options)),
    Match.when("Reschedule", () => admin.reschedule(command.target, { delay: 0 }, options)),
    Match.exhaustive,
    Effect.catchTags({
      NotFound: () => Effect.void,
      Conflict: (error) => (error.reason === "key" ? Effect.fail(error) : Effect.void),
      Invalid: (error) => (error.field === "schedule" ? Effect.void : Effect.fail(error))
    })
  )

  return yield* receipt(command)
})
