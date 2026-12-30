import { Effect, Match, Predicate, Schema } from "effect"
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
      (queue(value.action) || trigger(value.action)
        ? (trigger(value.action) || Schema.is(Policy.Name)(value.target)) && value.revision === null
        : Schema.is(Model.Id)(value.target)) &&
      (!value.failedChildren || value.action === "Retry")
  )
)

const reschedule = Schema.Literal("Reschedule")

const timing = Schema.Union([
  Schema.Struct({ action: reschedule, at: Time.Timestamp, delay: Schema.Null }),
  Schema.Struct({ action: reschedule, at: Schema.Null, delay: Time.Timestamp }),
  Schema.Struct({
    action: Schema.Literals(Action.literals.filter((action) => action !== "Reschedule")),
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

    if (queue(request.action)) {
      return result === null && receipt.outcome === "Applied"
    }

    if (trigger(request.action)) {
      return result === null && (receipt.outcome === "Applied" || receipt.outcome === "NotFound")
    }

    if (receipt.outcome !== "Applied") {
      return result === null
    }

    return result !== null && (request.action === "Retry" ? result.previousId : result.id) === request.target
  })
)

export const prepare = Effect.fnUntraced(function* (
  action: Action,
  target: string,
  options: Retry,
  schedule?: Time.Schedule
) {
  if (!Predicate.isObject(options)) {
    return yield* new Invalid({ field: "operation" })
  }

  const failedChildren = action === "Retry" && "children" in options

  if (failedChildren && !Schema.is(SelectiveRetry)(options)) {
    return yield* new Invalid({ field: "children" })
  }

  const at = schedule?.at === undefined ? null : yield* Time.instant(schedule.at, "at")
  const delay = schedule?.delay === undefined ? null : yield* Time.millis(schedule.delay, "delay", true)

  return yield* Schema.decodeEffect(Request)({
    key: options.key,
    actor: options.actor,
    reason: options.reason,
    revision: options.revision ?? null,
    action,
    target,
    at,
    delay,
    failedChildren
  }).pipe(Effect.mapError(() => new Invalid({ field: "operation" })))
})

export const command = (request: Request) => {
  if (request.action === "Reschedule") {
    return Model.Command.Reschedule({
      schedule: request.at !== null ? { at: request.at } : { delay: request.delay }
    })
  }

  return Match.value(request.action).pipe(
    Match.whenOr("PauseQueue", "ResumeQueue", () => null),
    Match.when("PauseTrigger", () => "pause" as const),
    Match.when("ResumeTrigger", () => "resume" as const),
    Match.when("RemoveTrigger", () => "remove" as const),
    Match.when("Pause", () => Model.Command.Pause()),
    Match.when("Resume", () => Model.Command.Resume()),
    Match.when("Cancel", () => Model.Command.Cancel()),
    Match.when("Retry", () => Model.Command.Retry({ failedChildren: request.failedChildren })),
    Match.exhaustive
  )
}

export const result = (receipt: Receipt) =>
  Match.value(receipt.outcome).pipe(
    Match.when("Applied", () =>
      receipt.result === null
        ? Effect.fail(new StorageError({ operation: "decode", outcome: "NotCommitted" }))
        : Effect.succeed(receipt.result)
    ),
    Match.when("NotFound", () => Effect.fail(new NotFound())),
    Match.when("StateConflict", () => Effect.fail(new Conflict({ reason: "state" }))),
    Match.when("RevisionConflict", () => Effect.fail(new Conflict({ reason: "revision" }))),
    Match.when("InvalidSchedule", () => Effect.fail(new Invalid({ field: "schedule" }))),
    Match.exhaustive
  )
