import * as Boolean from "effect/Boolean"
import * as Cron from "effect/Cron"
import * as Effect from "effect/Effect"
import * as Match from "effect/Match"
import * as Option from "effect/Option"
import * as Random from "effect/Random"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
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

const at = (definition: Definition, point: number, forward: boolean) =>
  Match.value(definition).pipe(
    Match.when({ every: Match.number }, ({ every }) =>
      Boolean.match(forward, {
        onTrue: () => point + every,
        onFalse: () => point - every
      })
    ),
    Match.orElse(({ cron: expression }) =>
      Result.match(Cron.parse(expression, definition.timeZone), {
        onFailure: () => NaN,
        onSuccess: (cron) =>
          Boolean.match(forward, {
            onTrue: () => Cron.next(cron, point),
            onFalse: () => Cron.prev(cron, point)
          }).getTime()
      })
    )
  )

export const advance = Effect.fnUntraced(function* (
  definition: Definition,
  lastOccurrence: Record["lastOccurrence"],
  count: number,
  installedAt?: number
) {
  const { startsAt, every } = definition

  const from = Math.max(
    lastOccurrence ?? -1,
    Option.match(Option.fromNullishOr(startsAt), {
      onNone: () => installedAt ?? -1,
      onSome: (start) => start - 1
    })
  )

  const occurrence = yield* Effect.try({
    try: () =>
      Option.match(Option.all([Option.fromNullishOr(startsAt), Option.fromNullishOr(every)]), {
        onSome: ([start, interval]) => start + (Math.floor((from - start) / interval) + 1) * interval,
        onNone: () => at(definition, from, true)
      }),
    catch: () => new Invalid({ field: "cron" })
  })

  yield* Effect.when(
    Effect.fail(new Invalid({ field: "schedule" })),
    Effect.succeed(!Number.isSafeInteger(occurrence) || occurrence <= from)
  )

  const done =
    occurrence > maximum ||
    (definition.limit !== null && count >= definition.limit) ||
    (definition.endsAt !== null && occurrence > definition.endsAt)

  const next = Option.some(occurrence).pipe(Option.filter(() => !done))

  const jitter = yield* Random.nextIntBetween(0, definition.jitter).pipe(
    Effect.when(Effect.succeed(!done && definition.jitter !== 0)),
    Effect.map(Option.getOrElse(() => 0))
  )

  return {
    definition,
    lastOccurrence,
    cancelAfter: 0,
    occurrence: Option.getOrNull(next),
    due: Option.getOrNull(Option.map(next, (time) => Math.min(maximum, time + jitter))),
    count,
    paused: false
  } satisfies Record
})

const selectDue = Effect.fnUntraced(function* (definition: Definition, occurrence: number, now: number) {
  const until = Math.min(now, definition.endsAt ?? maximum)

  const latest = yield* Effect.try({
    try: () =>
      Option.match(Option.fromNullishOr(definition.every), {
        onNone: () => at(definition, until + 1, false),
        onSome: (every) => occurrence + Math.floor((until - occurrence) / every) * every
      }),
    catch: () => new Invalid({ field: "schedule" })
  })

  const missed = latest > occurrence

  return {
    occurrence: Boolean.match(missed && definition.missed !== "catch-up", {
      onTrue: () => latest,
      onFalse: () => occurrence
    }),
    skip: missed && definition.missed === "skip"
  }
})

/** An occurrence is missed once the next logical occurrence is also due. */
export const due = Effect.fnUntraced(function* (record: Record, now: number) {
  const ready = Option.fromNullishOr(record.occurrence).pipe(
    Option.filter(() => !record.paused && record.due !== null && !(record.due > now))
  )

  return yield* Option.match(ready, {
    onNone: () => Effect.undefined,
    onSome: (occurrence) =>
      Boolean.match(record.cancelAfter > 0, {
        // An admitted replacement owns this logical slot until cancellation is complete.
        onTrue: () => Effect.succeed({ occurrence, skip: false }),
        onFalse: () => selectDue(record.definition, occurrence, now)
      })
  })
})
