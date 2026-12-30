import {
  type Command,
  type Launch,
  matches,
  type Snapshot
} from "@effect-jobs/playground-contracts/Dashboard"
import { eq } from "drizzle-orm"
import { Jobs, Run } from "effect-jobs"
import type * as Sqlite from "effect-jobs/sqlite"
import * as Array from "effect/Array"
import * as Effect from "effect/Effect"
import * as Match from "effect/Match"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import { launches } from "./persistence/Setup.js"
import { submit } from "./Storefront.js"

// The caller selects an isolated database before providing Jobs.Admin.
export const read = Effect.fnUntraced(function* (sandbox: string | null, id?: string) {
  const admin = yield* Jobs.Admin
  const runs = yield* Stream.runCollect(admin.runs().pipe(Stream.take(200)))

  const detail = yield* Option.fromUndefinedOr(id).pipe(
    Option.filter((key) => key.length > 0 && Array.some(runs, (run) => run.id === key)),
    Option.match({
      onNone: () => Effect.succeed(null),
      onSome: Effect.fnUntraced(function* (key: string) {
        return {
          id: key,
          events: yield* Stream.runCollect(admin.events(key)),
          history: yield* Stream.runCollect(admin.history(key))
        }
      })
    })
  )

  return { sandbox, runs, detail } satisfies Snapshot
})

export const launched = Effect.fnUntraced(function* (db: Sqlite.Database, request: Launch) {
  const [existing] = yield* db.select().from(launches).where(eq(launches.key, request.key))

  return yield* Option.match(Option.fromUndefinedOr(existing), {
    onNone: () => Effect.succeed(undefined),
    onSome: Effect.fnUntraced(function* (row: typeof launches.$inferSelect) {
      yield* Effect.fail(new Jobs.Conflict({ reason: "key" })).pipe(
        Effect.when(Effect.succeed(row.scenario !== request.scenario))
      )

      return yield* Schema.decodeEffect(Run.Id)(row.run).pipe(
        Effect.mapError(
          () => new Jobs.StorageError({ operation: "decode", outcome: "NotCommitted", reason: "InvalidData" })
        )
      )
    })
  })
})

export const launch = (db: Sqlite.Database, request: Launch) =>
  Jobs.transaction(
    Effect.gen(function* () {
      const prior = yield* launched(db, request)

      return yield* Option.match(Option.fromUndefinedOr(prior), {
        onSome: Effect.succeed,
        onNone: Effect.fnUntraced(function* () {
          const run = yield* submit(request.scenario, request.key)
          yield* db.insert(launches).values({ key: request.key, scenario: request.scenario, run })

          return run
        })
      })
    })
  )

export const receipt = Effect.fnUntraced(function* (command: Command) {
  const admin = yield* Jobs.Admin
  const evidence = yield* admin.receipt(command.key)

  yield* Effect.fail(new Jobs.Conflict({ reason: "key" })).pipe(
    Effect.when(Effect.succeed(!!evidence && !matches(command, evidence)))
  )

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
      Conflict: (error) =>
        Effect.fail(error).pipe(Effect.when(Effect.succeed(error.reason === "key")), Effect.asVoid),
      Invalid: (error) =>
        Effect.fail(error).pipe(Effect.when(Effect.succeed(error.field !== "schedule")), Effect.asVoid)
    })
  )

  return yield* receipt(command)
})
