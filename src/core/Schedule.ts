import { Cron, Effect, Option, Random, Result, Schema } from "effect"
import { Invalid } from "./Errors.js"
import { Count, Submission } from "./Model.js"
import { Key } from "./Policy.js"
import { maximum, Timestamp } from "./Time.js"

const interval = Timestamp.check(Schema.isGreaterThan(0))

const recurrence = Schema.is(
  Schema.Union([
    Schema.Struct({ every: interval, cron: Schema.Null }),
    Schema.Struct({ every: Schema.Null, cron: Schema.String })
  ])
)

export type Definition = typeof Definition.Type
export const Definition = Schema.Struct({
  id: Key,
  job: Submission,
  every: interval.pipe(Schema.NullOr),
  cron: Schema.String.pipe(Schema.NullOr),
  timeZone: Schema.String,
  startsAt: Timestamp.pipe(Schema.NullOr),
  endsAt: Timestamp.pipe(Schema.NullOr),
  limit: Count.check(Schema.isGreaterThan(0)).pipe(Schema.NullOr),
  jitter: Timestamp,
  overlap: Schema.Literals(["skip", "allow", "queue", "replace"]),
  missed: Schema.Literals(["latest", "skip", "catch-up"])
})
  .check(
    Schema.makeFilter(
      (value) => value.endsAt === null || value.startsAt === null || value.endsAt >= value.startsAt
    )
  )
  .pipe(Schema.refine((value) => recurrence(value)))

export type Record = typeof Record.Type
export const Record = Schema.Struct({
  definition: Definition,
  // Keep the processed frontier even when there is no next occurrence or retained run.
  lastOccurrence: Timestamp.pipe(Schema.NullOr),
  cancelAfter: Count,
  occurrence: Timestamp.pipe(Schema.NullOr),
  due: Timestamp.pipe(Schema.NullOr),
  paused: Schema.Boolean,
  count: Count
})

const parse = (expression: string, zone: string) => {
  const parsed = Cron.parse(expression, zone)

  return Result.isSuccess(parsed) ? Option.some(parsed.success) : Option.none<Cron.Cron>()
}

const at = (definition: Definition, point: number, forward: boolean) => {
  if (definition.every !== null) {
    return forward ? point + definition.every : point - definition.every
  }

  const cron = parse(definition.cron, definition.timeZone)

  if (Option.isNone(cron)) {
    return NaN
  }

  return (forward ? Cron.next(cron.value, point) : Cron.prev(cron.value, point)).getTime()
}

export const advance = Effect.fnUntraced(function* (
  definition: Definition,
  lastOccurrence: number | null,
  count: number,
  installedAt?: number
) {
  const { startsAt, every } = definition
  const from = Math.max(lastOccurrence ?? -1, startsAt === null ? (installedAt ?? -1) : startsAt - 1)

  const occurrence = yield* Effect.try({
    try: () =>
      startsAt !== null && every !== null
        ? startsAt + (Math.floor((from - startsAt) / every) + 1) * every
        : at(definition, from, true),
    catch: () => new Invalid({ field: "cron" })
  })

  if (!Number.isSafeInteger(occurrence) || occurrence <= from) {
    return yield* new Invalid({ field: "schedule" })
  }

  const done =
    occurrence > maximum ||
    (definition.limit !== null && count >= definition.limit) ||
    (definition.endsAt !== null && occurrence > definition.endsAt)

  const jitter = definition.jitter === 0 || done ? 0 : yield* Random.nextIntBetween(0, definition.jitter)

  return {
    definition,
    lastOccurrence,
    cancelAfter: 0,
    occurrence: done ? null : occurrence,
    due: done ? null : Math.min(maximum, occurrence + jitter),
    count,
    paused: false
  } satisfies Record
})

/** An occurrence is missed once the next logical occurrence is also due. */
export const due = Effect.fnUntraced(function* (record: Record, now: number) {
  const { definition, occurrence } = record

  if (record.paused || record.due === null || occurrence === null || record.due > now) {
    return undefined
  }

  // An admitted replacement owns this logical slot until cancellation is complete.
  if (record.cancelAfter > 0) {
    return { occurrence, skip: false }
  }

  const until = Math.min(now, definition.endsAt ?? maximum)

  const latest = yield* Effect.try({
    try: () =>
      definition.every === null
        ? at(definition, until + 1, false)
        : occurrence + Math.floor((until - occurrence) / definition.every) * definition.every,
    catch: () => new Invalid({ field: "schedule" })
  })

  const missed = latest > occurrence

  return {
    occurrence: missed && definition.missed !== "catch-up" ? latest : occurrence,
    skip: missed && definition.missed === "skip"
  }
})
