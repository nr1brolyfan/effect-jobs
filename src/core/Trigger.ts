import * as Data from "effect/Data"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { access, Client } from "./Client.ts"
import * as Codec from "./Codec.ts"
import { Invalid } from "./Errors.ts"
import { Key } from "./Policy.ts"
import * as Schedule from "./Schedule.ts"
import * as Telemetry from "./Telemetry.ts"
import * as Time from "./Time.ts"

export type Options<J extends Codec.Contract> = {
  readonly job: J
  readonly timeZone?: string
  readonly startsAt?: Time.Instant
  readonly endsAt?: Time.Instant
  readonly limit?: number
  readonly jitter?: Duration.Input
  readonly overlap?: Schedule.Definition["overlap"]
  readonly missed?: Schedule.Definition["missed"]
} & ([J["input"]["Type"]] extends [void]
  ? { readonly input?: void }
  : { readonly input: J["input"]["Type"] }) &
  (
    | { readonly cron: string; readonly every?: never }
    | { readonly every: Duration.Input; readonly cron?: never }
  )

export interface Trigger<R> {
  readonly _tag: "Trigger"
  readonly job: Codec.Contract
  readonly id: string
  readonly prepare: Effect.Effect<Schedule.Definition, Invalid, R>
}

const optionalTime = <A>(value: A | undefined, convert: (input: A) => Effect.Effect<number, Invalid>) =>
  Option.fromUndefinedOr(value).pipe(
    Option.map(convert),
    Effect.transposeOption,
    Effect.map(Option.getOrNull)
  )

export const make = <J extends Codec.Contract>(
  id: string,
  options: Options<J>
): Trigger<J["input"]["EncodingServices"]> => {
  const { job } = options

  const prepare = Effect.gen(function* () {
    const definition = yield* Schema.decodeEffect(Schedule.Definition)({
      id,
      job: yield* Codec.prepare(job, options.input, {}, 0),
      cron: Option.getOrNull(Option.fromNullishOr(options.cron)),
      every: yield* optionalTime(options.every, (value) => Time.millis(value, "every")),
      timeZone: options.timeZone ?? "UTC",
      startsAt: yield* optionalTime(options.startsAt, (value) => Time.instant(value, "startsAt")),
      endsAt: yield* optionalTime(options.endsAt, (value) => Time.instant(value, "endsAt")),
      limit: Option.getOrNull(Option.fromNullishOr(options.limit)),
      jitter: yield* Time.millis(options.jitter ?? 0, "jitter", true),
      overlap: options.overlap ?? "skip",
      missed: options.missed ?? "latest"
    }).pipe(Effect.mapError(() => new Invalid({ field: "trigger" })))

    return definition
  })

  return Data.taggedEnum<Trigger<J["input"]["EncodingServices"]>>().Trigger({ id, job, prepare })
}

export const get = (id: string) => {
  const action = (action: "pause" | "resume" | "remove" | "nextRun") =>
    Effect.gen(function* () {
      yield* Effect.when(
        Effect.fail(new Invalid({ field: "trigger.id" })),
        Effect.succeed(!Schema.is(Key)(id))
      )

      const client = yield* Client

      return yield* client.storage.trigger(id, action)
    })

  const pause = Effect.asVoid(action("pause"))

  const resume = Effect.asVoid(action("resume"))

  const remove = Effect.asVoid(action("remove"))

  return {
    id,
    pause,
    resume,
    remove,
    nextRun: action("nextRun")
  }
}

/**
 * A changed definition keeps the pause state, emitted count and last processed
 * logical time. An explicit start anchors the new schedule strictly beyond
 * processed occurrences, including skipped ones. Removal deletes the cursor.
 */
export const upsert = Effect.fnUntraced(function* <J extends Codec.Contract>(
  options: Options<J> & { readonly id: string }
) {
  const client = yield* access(options.job)
  const trigger = make(options.id, options)
  const definition = yield* trigger.prepare
  yield* client.storage.upsertTrigger(definition, true)

  return get(trigger.id)
}, Telemetry.observe("Jobs.trigger.upsert"))
