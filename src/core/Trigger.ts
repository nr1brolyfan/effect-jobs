import { Duration, Effect, Schema } from "effect"
import { access, Client } from "./Client.js"
import * as Codec from "./Codec.js"
import { Invalid } from "./Errors.js"
import { Key } from "./Policy.js"
import * as Schedule from "./Schedule.js"
import * as Telemetry from "./Telemetry.js"
import * as Time from "./Time.js"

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

export const make = <J extends Codec.Contract>(
  id: string,
  options: Options<J>
): Trigger<J["input"]["EncodingServices"]> => {
  const { job } = options

  return {
    _tag: "Trigger",
    id,
    job,
    prepare: Effect.gen(function* () {
      const definition = yield* Schema.decodeEffect(Schedule.Definition)({
        id,
        job: yield* Codec.prepare(job, options.input, {}, 0),
        cron: options.cron ?? null,
        every: options.every === undefined ? null : yield* Time.millis(options.every, "every"),
        timeZone: options.timeZone ?? "UTC",
        startsAt: options.startsAt === undefined ? null : yield* Time.instant(options.startsAt, "startsAt"),
        endsAt: options.endsAt === undefined ? null : yield* Time.instant(options.endsAt, "endsAt"),
        limit: options.limit ?? null,
        jitter: yield* Time.millis(options.jitter ?? 0, "jitter", true),
        overlap: options.overlap ?? "skip",
        missed: options.missed ?? "latest"
      }).pipe(Effect.mapError(() => new Invalid({ field: "trigger" })))

      return definition
    })
  }
}

export const get = (id: string) => {
  const action = (action: "pause" | "resume" | "remove" | "nextRun") =>
    Effect.gen(function* () {
      if (!Schema.is(Key)(id)) {
        return yield* new Invalid({ field: "trigger.id" })
      }

      const client = yield* Client

      return yield* client.storage.trigger(id, action)
    })

  return {
    id,
    pause: Effect.asVoid(action("pause")),
    resume: Effect.asVoid(action("resume")),
    remove: Effect.asVoid(action("remove")),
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
