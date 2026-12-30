import { Effect, Schema } from "effect"
import { canonicalText } from "../internal/codec/CanonicalJson.js"
import { prepareProjection } from "../internal/codec/ProtectedProjection.js"
import { decodeJobPayload, encodeJobPayload } from "../JobPayloadCodec.js"
import { Invalid, StorageError } from "./Errors.js"
import type { Artifact, Reference } from "./Model.js"
import * as Model from "./Model.js"
import * as Policy from "./Policy.js"
import * as Telemetry from "./Telemetry.js"
import * as Time from "./Time.js"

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
const invalidData = () => new StorageError({ operation: "decode", outcome: "NotCommitted" })

export const validate = Effect.fnUntraced(function* (job: Contract) {
  if (!Schema.is(Model.Reference)(job) || !Schema.is(Policy.Name)(job.queue)) {
    return yield* new Invalid({ field: "job" })
  }

  yield* prepareProjection(Schema.toCodecJson(job.input)).pipe(
    Effect.mapError(() => new Invalid({ field: "input.schema" }))
  )
})

export const prepare = Effect.fnUntraced(function* <J extends Contract>(
  job: J,
  input: J["input"]["Type"],
  options: SubmitOptions,
  now: number,
  signal: string | null = null
): Effect.fn.Return<Model.Submission, Invalid, J["input"]["EncodingServices"]> {
  const availableAt = yield* Time.scheduledAt(options, now)
  const deadline = options.deadline === undefined ? null : yield* Time.instant(options.deadline, "deadline")
  const priority = options.priority ?? 0

  if (signal === null && deadline !== null && deadline <= Math.max(now, availableAt)) {
    return yield* new Invalid({ field: "deadline" })
  }

  if (!Schema.is(Model.Priority)(priority)) {
    return yield* new Invalid({ field: "priority" })
  }

  const key = options.key

  if (key !== undefined && !Schema.is(Policy.Key)(key)) {
    return yield* new Invalid({ field: "key" })
  }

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
    deadline,
    key: key ?? null,
    priority,
    metadata,
    signal,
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
