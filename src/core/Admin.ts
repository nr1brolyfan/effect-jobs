import { Context, Effect, Layer, Metric, Option, Schema, Stream } from "effect"
import { CleanupOptions } from "./Cleanup.js"
import * as Diagnostics from "./Diagnostics.js"
import { Invalid, NotFound, StorageError } from "./Errors.js"
import * as Model from "./Model.js"
import * as Operation from "./Operation.js"
import * as Policy from "./Policy.js"
import { Store } from "./Store.js"
import * as Telemetry from "./Telemetry.js"
import type * as Time from "./Time.js"

const make = Effect.gen(function* () {
  const storage = yield* Store

  const inspect = Effect.fnUntraced(function* (id: string) {
    if (!Schema.is(Model.Id)(id)) {
      return yield* new Invalid({ field: "id" })
    }

    return Model.status(yield* storage.read(id))
  }, Telemetry.observe("Jobs.inspect"))

  const queue = (action: "PauseQueue" | "ResumeQueue") => (name: string, audit: Operation.Audit) =>
    Operation.prepare(action, name, audit).pipe(Effect.flatMap(storage.operate), Effect.asVoid)

  const trigger =
    (action: "PauseTrigger" | "ResumeTrigger" | "RemoveTrigger") => (id: string, audit: Operation.Audit) =>
      Operation.prepare(action, id, audit).pipe(
        Effect.flatMap(storage.operate),
        Effect.flatMap((receipt) =>
          receipt.outcome === "NotFound" ? Effect.fail(new NotFound()) : Effect.void
        )
      )

  const change = (action: "Pause" | "Resume" | "Cancel") => (id: string, options: Operation.Change) =>
    Operation.prepare(action, id, options).pipe(
      Effect.flatMap(storage.operate),
      Effect.flatMap(Operation.result)
    )

  return {
    inspect,
    diagnostics: Effect.fnUntraced(function* (options: Diagnostics.DiagnosticOptions = {}) {
      const request = yield* Schema.decodeEffect(Diagnostics.DiagnosticOptions)(options).pipe(
        Effect.mapError(() => new Invalid({ field: "diagnostics" }))
      )

      const report = yield* storage.diagnostics(request)

      if (request.publish) {
        yield* Diagnostics.publish(report)
      }

      return report
    }, Telemetry.observe("Jobs.diagnostics")),
    pause: queue("PauseQueue"),
    resume: queue("ResumeQueue"),
    pauseTrigger: trigger("PauseTrigger"),
    resumeTrigger: trigger("ResumeTrigger"),
    removeTrigger: trigger("RemoveTrigger"),
    isPaused: Effect.fnUntraced(function* (name: string) {
      if (!Schema.is(Policy.Name)(name)) {
        return yield* new Invalid({ field: "queue" })
      }

      return yield* storage.isPaused(name)
    }),
    cancel: change("Cancel"),
    pauseRun: change("Pause"),
    resumeRun: change("Resume"),
    retry: (id: string, options: Operation.Retry) =>
      Operation.prepare("Retry", id, options, undefined, options.children === "failed").pipe(
        Effect.flatMap(storage.operate),
        Effect.flatMap(Operation.result)
      ),
    reschedule: (id: string, schedule: Time.Schedule, options: Operation.Change) =>
      Operation.prepare("Reschedule", id, options, schedule).pipe(
        Effect.flatMap(storage.operate),
        Effect.flatMap(Operation.result)
      ),
    receipt: Effect.fnUntraced(function* (key: string) {
      if (!Schema.is(Operation.Audit.fields.key)(key)) {
        return yield* new Invalid({ field: "key" })
      }

      return yield* storage.receipt(key)
    }),
    /** Bounded pages in insertion order. Target is a run ID, trigger ID or queue name. */
    history: (target?: string) =>
      Stream.paginate(
        0,
        Effect.fnUntraced(function* (after) {
          if (target !== undefined && !Schema.is(Policy.Key)(target)) {
            return yield* new Invalid({ field: "target" })
          }

          const page = yield* storage.history(target, after)

          return [page.items, Option.fromNullishOr(page.next)] as const
        })
      ),
    /** Point-in-time upper bound, unlike the live stream on a typed Run. */
    events: (id: string, after = 0) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const status = yield* inspect(id)

          if (!Schema.is(Model.Count)(after) || after > status.revision) {
            return yield* new Invalid({ field: "cursor" })
          }

          return Stream.paginate(
            after,
            Effect.fnUntraced(function* (cursor) {
              if (cursor === status.revision) {
                return [[], Option.none<number>()] as const
              }

              const events = (yield* storage.events(status, cursor)).slice(0, status.revision - cursor)

              if (
                !events.length ||
                events.some(
                  (event, index) =>
                    event.id !== id ||
                    event.cursor !== cursor + index + 1 ||
                    Model.identity(event) !== Model.identity(status)
                )
              ) {
                return yield* new StorageError({ operation: "decode", outcome: "NotCommitted" })
              }

              const next = cursor + events.length

              return [events, next < status.revision ? Option.some(next) : Option.none<number>()] as const
            })
          )
        })
      ),
    runs: (filter: Model.Filter = {}) =>
      Stream.unwrap(
        Schema.decodeEffect(Model.Filter)(filter).pipe(
          Effect.mapError(() => new Invalid({ field: "filter" })),
          Effect.map((validated) =>
            Stream.paginate(
              0,
              Effect.fnUntraced(function* (after) {
                const page = yield* storage.list(validated, after)

                return [page.items, Option.fromNullishOr(page.next)] as const
              })
            )
          )
        )
      ),
    cleanup: Effect.fnUntraced(function* (options: CleanupOptions) {
      const request = yield* Schema.decodeEffect(CleanupOptions)(options).pipe(
        Effect.mapError(() => new Invalid({ field: "cleanup" }))
      )

      const report = yield* storage.cleanup(request)
      yield* Metric.update(Telemetry.removed, report.removed).pipe(Telemetry.record)

      return report
    }, Telemetry.observe("Jobs.cleanup"))
  }
})

/** Grant only to callers authorized for the whole storage namespace. */
export class Admin extends Context.Service<Admin, Effect.Success<typeof make>>()("effect-jobs/Admin") {
  static readonly layer = Layer.effect(Admin, make)
}
