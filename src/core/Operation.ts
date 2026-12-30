import * as Array from "effect/Array"
import * as Boolean from "effect/Boolean"
import * as Effect from "effect/Effect"
import * as Match from "effect/Match"
import * as Option from "effect/Option"
import * as Predicate from "effect/Predicate"
import * as Schema from "effect/Schema"
import { Conflict, Invalid, NotFound, StorageError } from "./Errors.js"
import * as Model from "./Model.js"
import * as Policy from "./Policy.js"
import * as Time from "./Time.js"

const auditField = Policy.Key.check(Schema.isTrimmed(), Schema.isPattern(/^[^\p{Cc}]+$/u))

/** Stable application request identity, authenticated actor reference and a non-sensitive reason. */
export type Audit = typeof Audit.Type
export const Audit = Schema.Struct({
  key: auditField,
  actor: auditField,
  reason: auditField
})

export interface Change extends Audit {
  /** Reject stale operator decisions while holding the same lock as the transition. */
  readonly revision?: number
}

export const SelectiveRetry = Schema.Struct({ children: Schema.Literal("failed") })
export interface Retry extends Change, Partial<typeof SelectiveRetry.Type> {}

export type Action = typeof Action.Type
export const Action = Schema.Literals([
  "PauseQueue",
  "ResumeQueue",
  "PauseTrigger",
  "ResumeTrigger",
  "RemoveTrigger",
  "Pause",
  "Resume",
  "Cancel",
  "Reschedule",
  "Retry"
])

const queue = (action: Action) => action === "PauseQueue" || action === "ResumeQueue"

const trigger = (action: Action) =>
  action === "PauseTrigger" || action === "ResumeTrigger" || action === "RemoveTrigger"

const requestFields = Schema.Struct({
  ...Audit.fields,
  action: Action,
  target: Policy.Key,
  revision: Model.Count.pipe(Schema.NullOr),
  failedChildren: Schema.Boolean,
  at: Time.Timestamp.pipe(Schema.NullOr),
  delay: Time.Timestamp.pipe(Schema.NullOr)
}).check(
  Schema.makeFilter(
    (value) =>
      Boolean.match(queue(value.action) || trigger(value.action), {
        onTrue: () =>
          (trigger(value.action) || Schema.is(Policy.Name)(value.target)) &&
          Option.isNone(Option.fromNullishOr(value.revision)),
        onFalse: () => Schema.is(Model.Id)(value.target)
      }) &&
      (!value.failedChildren || value.action === "Retry")
  )
)

const reschedule = Schema.Literal("Reschedule")

const timing = Schema.Union([
  Schema.Struct({ action: reschedule, at: Time.Timestamp, delay: Schema.Null }),
  Schema.Struct({ action: reschedule, at: Schema.Null, delay: Time.Timestamp }),
  Schema.Struct({
    action: Schema.Literals(Array.filter(Action.literals, (action) => action !== "Reschedule")),
    at: Schema.Null,
    delay: Schema.Null
  })
])

const validTiming = Schema.is(timing)
export type Request = typeof Request.Type
export const Request = requestFields.pipe(Schema.refine((value) => validTiming(value)))

/** Self-contained audit evidence survives ordinary result cleanup. */
export type Receipt = typeof Receipt.Type
export const Receipt = Schema.Struct({
  request: Request,
  observedAt: Time.Timestamp,
  outcome: Schema.Literals(["Applied", "NotFound", "StateConflict", "RevisionConflict", "InvalidSchedule"]),
  result: Model.Status.pipe(Schema.NullOr)
}).check(
  Schema.makeFilter((receipt) => {
    const { request, result } = receipt

    return Option.match(Option.fromNullishOr(result), {
      onNone: () =>
        Match.value(request.action).pipe(
          Match.when(queue, () => receipt.outcome === "Applied"),
          Match.when(trigger, () => receipt.outcome === "Applied" || receipt.outcome === "NotFound"),
          Match.orElse(() => receipt.outcome !== "Applied")
        ),
      onSome: (status) =>
        !queue(request.action) &&
        !trigger(request.action) &&
        receipt.outcome === "Applied" &&
        Boolean.match(request.action === "Retry", {
          onTrue: () => status.previousId === request.target,
          onFalse: () => status.id === request.target
        })
    })
  })
)

export const prepare = Effect.fnUntraced(function* (
  action: Action,
  target: string,
  options: Retry,
  schedule?: Time.Schedule
) {
  yield* Effect.fail(new Invalid({ field: "operation" })).pipe(
    Effect.when(Effect.succeed(!Predicate.isObject(options)))
  )

  const failedChildren = action === "Retry" && "children" in options

  yield* Effect.fail(new Invalid({ field: "children" })).pipe(
    Effect.when(Effect.succeed(failedChildren && !Schema.is(SelectiveRetry)(options)))
  )

  const at = yield* Option.match(Option.fromUndefinedOr(schedule?.at), {
    onNone: () => Effect.succeedNone,
    onSome: (value) => Effect.asSome(Time.instant(value, "at"))
  })

  const delay = yield* Option.match(Option.fromUndefinedOr(schedule?.delay), {
    onNone: () => Effect.succeedNone,
    onSome: (value) => Effect.asSome(Time.millis(value, "delay", true))
  })

  return yield* Schema.decodeEffect(Request)({
    key: options.key,
    actor: options.actor,
    reason: options.reason,
    revision: Option.getOrNull(Option.fromUndefinedOr(options.revision)),
    action,
    target,
    at: Option.getOrNull(at),
    delay: Option.getOrNull(delay),
    failedChildren
  }).pipe(Effect.mapError(() => new Invalid({ field: "operation" })))
})

export const command = (request: Request) => {
  return Match.value(request).pipe(
    Match.when({ action: "Reschedule", at: Predicate.isNumber }, ({ at }) =>
      Model.Command.Reschedule({ schedule: { at } })
    ),
    Match.when({ action: "Reschedule", delay: Predicate.isNumber }, ({ delay }) =>
      Model.Command.Reschedule({ schedule: { delay } })
    ),
    Match.when({ action: Match.is("PauseQueue", "ResumeQueue") }, ({ action }) => action),
    Match.when({ action: "PauseTrigger" }, () => "pause" as const),
    Match.when({ action: "ResumeTrigger" }, () => "resume" as const),
    Match.when({ action: "RemoveTrigger" }, () => "remove" as const),
    Match.when({ action: "Pause" }, () => Model.Command.Pause()),
    Match.when({ action: "Resume" }, () => Model.Command.Resume()),
    Match.when({ action: "Cancel" }, () => Model.Command.Cancel()),
    Match.when({ action: "Retry" }, () => Model.Command.Retry({ failedChildren: request.failedChildren })),
    Match.exhaustive
  )
}

export const result = (receipt: Receipt) =>
  Match.value(receipt.outcome).pipe(
    Match.when("Applied", () =>
      Effect.fromOption(
        Option.fromNullishOr(receipt.result),
        () => new StorageError({ operation: "decode", outcome: "NotCommitted", reason: "InvalidData" })
      )
    ),
    Match.when("NotFound", () => Effect.fail(new NotFound())),
    Match.when("StateConflict", () => Effect.fail(new Conflict({ reason: "state" }))),
    Match.when("RevisionConflict", () => Effect.fail(new Conflict({ reason: "revision" }))),
    Match.when("InvalidSchedule", () => Effect.fail(new Invalid({ field: "schedule" }))),
    Match.exhaustive
  )
