/**
 * Encodes and validates bounded canonical payloads and protected semantic projections.
 */
import { Cause, Effect, Result, Schema, SchemaAST } from "effect"
import {
  JobPayloadCodecError,
  jobPayloadFormatVersion,
  maximumJobPayloadBytes,
  maximumJobSemanticProjectionBytes
} from "./JobContract.js"
import type {
  JobPayloadEncoder,
  JobPayloadDecoder,
  EncodedJobPayload
} from "./JobContract.js"
import {
  bytesEqual,
  canonicalBytes,
  checkDecodedContainers
} from "./internal/codec/CanonicalJson.js"
import { prepareProjection, project } from "./internal/codec/ProtectedProjection.js"

const strict = { onExcessProperty: "error" } as const

const prepareCodecProjection = (schema: Schema.Top) =>
  prepareProjection(schema).pipe(
    Effect.mapError(
      (issue) =>
        new JobPayloadCodecError({
          reason:
            issue.reason === "schema-path-too-long" ? issue.reason : "invalid-schema"
        })
    )
  )

/**
 * Encodes the validated wire representation, not the decoded domain object.
 * Structs, arrays, absent optional keys and unions are supported. Domain
 * transforms must have a JSON encoded side; transforms across protected markers,
 * recursive/custom shapes, records and tuples fail with invalid-schema.
 * If a transformation leaves multiple matching wire branches, they must agree
 * about which paths are protected.
 * Each returned buffer is owned independently by this execution. Receivers must
 * copy buffers before retaining them; readonly properties do not freeze bytes.
 * Requires the Schema's encoding services; failures are JobPayloadCodecError.
 * Finite fractional numbers are supported; NaN and infinities are rejected.
 *
 * @example
 * ```ts
 * import { Effect, Schema } from "effect"
 * import * as Codec from "effect-jobs/JobPayloadCodec"
 *
 * const payload = Schema.Struct({ amount: Schema.Number })
 * const roundTrip = Effect.gen(function* () {
 *   const encoded = yield* Codec.encodeJobPayload(payload, { amount: 1.5 })
 *   return yield* Codec.decodeJobPayload(payload, encoded)
 * })
 * ```
 *
 * @see {@link decodeJobPayload} for artifact validation and domain decoding
 * @category encoding
 */
export const encodeJobPayload: JobPayloadEncoder = Effect.fnUntraced(function* <
  S extends Schema.Top
>(schema: S, payload: S["Type"]) {
  const { ast, checkedUnions } = yield* prepareCodecProjection(schema)
  yield* checkDecodedContainers(payload)
  // Check own marker fields before Schema can rebuild inherited properties.
  yield* project(SchemaAST.toType(schema.ast), payload)
  const encoded = yield* Schema.encodeEffect(
    schema,
    strict
  )(payload).pipe(
    Effect.catchCause((cause) =>
      Effect.failCause(
        Cause.map(cause, () => new JobPayloadCodecError({ reason: "invalid-schema" }))
      )
    )
  )
  const payloadBytes = yield* canonicalBytes(
    encoded,
    maximumJobPayloadBytes,
    "payload-too-large"
  )
  // Canonicalization can change what wire checks and union selection observe.
  const value = yield* parse(payloadBytes)
  yield* Schema.decodeUnknownEffect(
    Schema.make<Schema.Codec<unknown>>(ast),
    strict
  )(value).pipe(
    Effect.catchCause((cause) =>
      Effect.failCause(
        Cause.map(cause, () => new JobPayloadCodecError({ reason: "invalid-schema" }))
      )
    )
  )
  const projection = yield* project(ast, value, checkedUnions)
  const semanticProjectionBytes = yield* canonicalBytes(
    projection,
    maximumJobSemanticProjectionBytes,
    "projection-too-large",
    // The representation envelope is not an application-data depth level.
    -1
  )
  return { formatVersion: jobPayloadFormatVersion, payloadBytes, semanticProjectionBytes }
})

const readArtifact = (encoded: EncodedJobPayload) =>
  Effect.suspend(() =>
    Effect.fromResult(
      Result.gen(function* () {
        const valid = yield* Result.try({
          // Foreign getters/proxies can throw even for the typed artifact port.
          try: () =>
            encoded.formatVersion === jobPayloadFormatVersion &&
            encoded.payloadBytes instanceof Uint8Array &&
            encoded.semanticProjectionBytes instanceof Uint8Array,
          catch: (error) =>
            error instanceof JobPayloadCodecError
              ? error
              : new JobPayloadCodecError({ reason: "invalid-encoding" })
        })
        if (!valid) {
          return yield* Result.fail(
            new JobPayloadCodecError({ reason: "invalid-encoding" })
          )
        }
        const payloadLength = yield* Result.try({
          try: () => encoded.payloadBytes.byteLength,
          catch: (error) =>
            error instanceof JobPayloadCodecError
              ? error
              : new JobPayloadCodecError({ reason: "invalid-encoding" })
        })
        if (payloadLength > maximumJobPayloadBytes) {
          return yield* Result.fail(
            new JobPayloadCodecError({ reason: "payload-too-large" })
          )
        }
        const projectionLength = yield* Result.try({
          try: () => encoded.semanticProjectionBytes.byteLength,
          catch: (error) =>
            error instanceof JobPayloadCodecError
              ? error
              : new JobPayloadCodecError({ reason: "invalid-encoding" })
        })
        if (projectionLength > maximumJobSemanticProjectionBytes) {
          return yield* Result.fail(
            new JobPayloadCodecError({ reason: "projection-too-large" })
          )
        }
        // Snapshot before any application service can yield or mutate retained input.
        return yield* Result.try({
          try: () => ({
            payloadBytes: new Uint8Array(encoded.payloadBytes),
            semanticProjectionBytes: new Uint8Array(encoded.semanticProjectionBytes)
          }),
          catch: (error) =>
            error instanceof JobPayloadCodecError
              ? error
              : new JobPayloadCodecError({ reason: "invalid-encoding" })
        })
      })
    )
  )

const parse = (bytes: Uint8Array) =>
  Effect.try({
    try: (): unknown =>
      JSON.parse(
        new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes)
      ),
    catch: () => new JobPayloadCodecError({ reason: "invalid-encoding" })
  })

/**
 * Validates canonical format, bounds, Schema and semantic projection before
 * domain decoding. Requires the Schema's decoding services; fails with
 * JobPayloadCodecError. Consistent projection bytes are not authenticity.
 *
 * @category decoding
 */
export const decodeJobPayload: JobPayloadDecoder = Effect.fnUntraced(function* <
  S extends Schema.Top
>(schema: S, encoded: EncodedJobPayload) {
  const snapshot = yield* readArtifact(encoded)
  const { ast, checkedUnions } = yield* prepareCodecProjection(schema)
  const value = yield* parse(snapshot.payloadBytes)
  const payloadBytes = yield* canonicalBytes(
    value,
    maximumJobPayloadBytes,
    "payload-too-large"
  )
  const suppliedProjection = yield* parse(snapshot.semanticProjectionBytes)
  const suppliedBytes = yield* canonicalBytes(
    suppliedProjection,
    maximumJobSemanticProjectionBytes,
    "projection-too-large",
    -1
  )
  if (
    !bytesEqual(payloadBytes, snapshot.payloadBytes) ||
    !bytesEqual(suppliedBytes, snapshot.semanticProjectionBytes)
  ) {
    return yield* new JobPayloadCodecError({ reason: "invalid-encoding" })
  }
  yield* Schema.decodeUnknownEffect(
    Schema.make<Schema.Codec<unknown>>(ast),
    strict
  )(value).pipe(
    Effect.catchCause((cause) =>
      Effect.failCause(
        Cause.map(cause, () => new JobPayloadCodecError({ reason: "invalid-schema" }))
      )
    )
  )
  const projection = yield* project(ast, value, checkedUnions)
  const projectionBytes = yield* canonicalBytes(
    projection,
    maximumJobSemanticProjectionBytes,
    "projection-too-large",
    -1
  )
  if (!bytesEqual(projectionBytes, snapshot.semanticProjectionBytes)) {
    return yield* new JobPayloadCodecError({ reason: "projection-mismatch" })
  }
  const decoded = yield* Schema.decodeUnknownEffect(
    schema,
    strict
  )(value).pipe(
    Effect.catchCause((cause) =>
      Effect.failCause(
        Cause.map(cause, () => new JobPayloadCodecError({ reason: "invalid-schema" }))
      )
    )
  )
  yield* checkDecodedContainers(decoded)
  return decoded
})
