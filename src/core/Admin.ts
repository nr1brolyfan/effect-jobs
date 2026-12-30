import * as Array from "effect/Array"
import * as Boolean from "effect/Boolean"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Metric from "effect/Metric"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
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
    yield* Effect.when(
      Effect.failSync(() => new Invalid({ field: "id" })),
      Effect.succeed(!Schema.is(Model.Id)(id))
    )

    return Model.status(yield* storage.read(id))
  }, Telemetry.observe("Jobs.inspect"))

  const queue = (action: "PauseQueue" | "ResumeQueue") => (name: string, audit: Operation.Audit) =>
    Operation.prepare(action, name, audit).pipe(Effect.flatMap(storage.operate), Effect.asVoid)

  const trigger =
    (action: "PauseTrigger" | "ResumeTrigger" | "RemoveTrigger") => (id: string, audit: Operation.Audit) =>
      Operation.prepare(action, id, audit).pipe(
        Effect.flatMap(storage.operate),
        Effect.flatMap((receipt) =>
          Effect.when(
            Effect.failSync(() => new NotFound()),
            Effect.succeed(receipt.outcome === "NotFound")
          ).pipe(Effect.asVoid)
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

      yield* Effect.when(
        Effect.suspend(() => Diagnostics.publish(report)),
        Effect.succeed(request.publish === true)
      )

      return report
    }, Telemetry.observe("Jobs.diagnostics")),
    pause: queue("PauseQueue"),
    resume: queue("ResumeQueue"),
    pauseTrigger: trigger("PauseTrigger"),
    resumeTrigger: trigger("ResumeTrigger"),
    removeTrigger: trigger("RemoveTrigger"),
    isPaused: Effect.fnUntraced(function* (name: string) {
      yield* Effect.when(
        Effect.failSync(() => new Invalid({ field: "queue" })),
        Effect.succeed(!Schema.is(Policy.Name)(name))
      )

      return yield* storage.isPaused(name)
    }),
    cancel: change("Cancel"),
    pauseRun: change("Pause"),
    resumeRun: change("Resume"),
    retry: (id: string, options: Operation.Retry) =>
      Operation.prepare("Retry", id, options).pipe(
        Effect.flatMap(storage.operate),
        Effect.flatMap(Operation.result)
      ),
    reschedule: (id: string, schedule: Time.Schedule, options: Operation.Change) =>
      Operation.prepare("Reschedule", id, options, schedule).pipe(
        Effect.flatMap(storage.operate),
        Effect.flatMap(Operation.result)
      ),
    receipt: Effect.fnUntraced(function* (key: string) {
      yield* Effect.when(
        Effect.failSync(() => new Invalid({ field: "key" })),
        Effect.succeed(!Schema.is(Operation.Audit.fields.key)(key))
      )

      return yield* storage.receipt(key)
    }),
    /** Bounded pages in insertion order. Target is a run ID, trigger ID or queue name. */
    history: (target?: string) =>
      Stream.paginate(
        0,
        Effect.fnUntraced(function* (after) {
          yield* Effect.when(
            Effect.failSync(() => new Invalid({ field: "target" })),
            Effect.succeed(target !== undefined && !Schema.is(Policy.Key)(target))
          )

          const page = yield* storage.history(target, after)

          return [page.items, Option.fromNullishOr(page.next)] as const
        })
      ),
    /** Point-in-time upper bound, unlike the live stream on a typed Run. */
    events: (id: string, after = 0) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const status = yield* inspect(id)

          yield* Effect.when(
            Effect.failSync(() => new Invalid({ field: "cursor" })),
            Effect.succeed(!Schema.is(Model.Count)(after) || after > status.revision)
          )

          return Stream.paginate(after, (cursor) =>
            Boolean.match(cursor === status.revision, {
              onTrue: () => Effect.succeed([[], Option.none<number>()] as const),
              onFalse: () =>
                Effect.gen(function* () {
                  const events = Array.take(yield* storage.events(status, cursor), status.revision - cursor)

                  const invalid =
                    Array.isArrayEmpty(events) ||
                    Array.some(
                      events,
                      (event, index) =>
                        event.id !== id ||
                        event.cursor !== cursor + index + 1 ||
                        Model.identity(event) !== Model.identity(status)
                    )

                  yield* Effect.when(
                    Effect.failSync(
                      () =>
                        new StorageError({
                          operation: "decode",
                          outcome: "NotCommitted",
                          reason: "InvalidData"
                        })
                    ),
                    Effect.succeed(invalid)
                  )

                  const next = cursor + events.length

                  return [events, Option.liftPredicate(next, (value) => value < status.revision)] as const
                })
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
  // oxlint-disable-next-line effecttsgo/no-static-layer-on-service -- The public Jobs.Admin.layer installation API requires this static layer.
  static readonly layer = Layer.effect(Admin, make)
}
