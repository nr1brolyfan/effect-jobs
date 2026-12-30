import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { canonicalText } from "../internal/codec/CanonicalJson.ts"
import { prepareProjection } from "../internal/codec/ProtectedProjection.ts"
import { decodeJobPayload, encodeJobPayload } from "../JobPayloadCodec.ts"
import { Invalid, StorageError } from "./Errors.ts"
import type { Artifact, Reference } from "./Model.ts"
import * as Model from "./Model.ts"
import * as Policy from "./Policy.ts"
import * as Telemetry from "./Telemetry.ts"
import * as Time from "./Time.ts"

export interface Contract extends Reference {
  readonly input: Schema.Top
  readonly success: Schema.Top
  readonly error: Schema.Top
  readonly queue: string
}

export type SubmitOptions = Partial<Time.Schedule> & {
  readonly key?: string
  readonly priority?: number
  readonly deadline?: Time.Instant
  readonly metadata?: Schema.JsonObject
}

const decoder = new TextDecoder()
const encoder = new TextEncoder()

const invalidData = () =>
  new StorageError({ operation: "decode", outcome: "NotCommitted", reason: "InvalidData" })

export const validate = Effect.fnUntraced(function* (job: Contract) {
  yield* Effect.fail(new Invalid({ field: "job" })).pipe(
    Effect.when(Effect.succeed(!Schema.is(Model.Reference)(job) || !Schema.is(Policy.Name)(job.queue)))
  )

  yield* prepareProjection(Schema.toCodecJson(job.input)).pipe(
    Effect.mapError(() => new Invalid({ field: "input.schema" }))
  )
})

export const prepare = Effect.fnUntraced(function* <J extends Contract>(
  job: J,
  input: J["input"]["Type"],
  options: SubmitOptions,
  now: number,
  signal: Option.Option<string> = Option.none()
): Effect.fn.Return<Model.Submission, Invalid, J["input"]["EncodingServices"]> {
  const availableAt = yield* Time.scheduledAt(options, now)

  const deadline = yield* Option.match(Option.fromUndefinedOr(options.deadline), {
    onNone: () => Effect.succeed(Option.none<number>()),
    onSome: (value) => Effect.asSome(Time.instant(value, "deadline"))
  })

  const priority = options.priority ?? 0

  yield* Effect.fail(new Invalid({ field: "deadline" })).pipe(
    Effect.when(
      Effect.succeed(
        Option.isNone(signal) && Option.exists(deadline, (time) => time <= Math.max(now, availableAt))
      )
    )
  )

  yield* Effect.fail(new Invalid({ field: "priority" })).pipe(
    Effect.when(Effect.succeed(!Schema.is(Model.Priority)(priority)))
  )

  const key = options.key

  yield* Effect.fail(new Invalid({ field: "key" })).pipe(
    Effect.when(Effect.succeed(key !== undefined && !Schema.is(Policy.Key)(key)))
  )

  const text = yield* Effect.fromResult(
    canonicalText(options.metadata ?? {}, 4096, "payload-too-large")
  ).pipe(Effect.mapError(() => new Invalid({ field: "metadata" })))

  const metadata = yield* Schema.decodeEffect(Schema.fromJsonString(Schema.JsonObject))(text).pipe(
    Effect.mapError(() => new Invalid({ field: "metadata" }))
  )

  const encoded = yield* encodeJobPayload(Schema.toCodecJson<J["input"]>(job.input), input).pipe(
    Telemetry.invoke,
    Effect.mapError(() => new Invalid({ field: "input" }))
  )

  return {
    name: job.name,
    version: job.version,
    queue: job.queue,
    availableAt,
    deadline: Option.getOrNull(deadline),
    key: Option.getOrNull(Option.fromUndefinedOr(key)),
    priority,
    metadata,
    signal: Option.getOrNull(signal),
    input: {
      json: decoder.decode(encoded.payloadBytes),
      projection: decoder.decode(encoded.semanticProjectionBytes)
    }
  }
})

export const read = <S extends Schema.Top>(schema: S, input: Artifact) =>
  decodeJobPayload(Schema.toCodecJson(schema), {
    formatVersion: 1,
    payloadBytes: encoder.encode(input.json),
    semanticProjectionBytes: encoder.encode(input.projection)
  }).pipe(Telemetry.invoke, Effect.mapError(invalidData))

export const result = <S extends Schema.Top>(schema: S, value: S["Type"]) =>
  Schema.encodeEffect(Schema.toCodecJson(schema), { onExcessProperty: "error" })(value).pipe(
    Telemetry.invoke,
    Effect.flatMap((json) => Effect.fromResult(canonicalText(json, 65_536, "payload-too-large"))),
    Effect.mapError(() => new Invalid({ field: "result" }))
  )

export const decode = <S extends Schema.Top>(schema: S, value: string) =>
  Schema.decodeEffect(Schema.fromJsonString(Schema.toCodecJson(schema)))(value).pipe(
    Telemetry.invoke,
    Effect.mapError(invalidData)
  )
