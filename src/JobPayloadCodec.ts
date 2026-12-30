/**
 * Encodes and validates bounded canonical payloads and protected semantic projections.
 */
import * as Boolean from "effect/Boolean"
import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Match from "effect/Match"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import * as SchemaAST from "effect/SchemaAST"
import {
  JobPayloadCodecError,
  jobPayloadFormatVersion,
  maximumJobPayloadBytes,
  maximumJobSemanticProjectionBytes
} from "./internal/codec/Artifact.ts"
import type { JobPayloadEncoder, JobPayloadDecoder, EncodedJobPayload } from "./internal/codec/Artifact.ts"
import { bytesEqual, canonicalBytes, checkDecodedContainers } from "./internal/codec/CanonicalJson.ts"
import { prepareProjection, project } from "./internal/codec/ProtectedProjection.ts"

const strict = { onExcessProperty: "error" } as const

const prepareCodecProjection = (schema: Schema.Top) =>
  prepareProjection(schema).pipe(
    Effect.mapError(
      (issue) =>
        new JobPayloadCodecError({
          reason: Boolean.match(issue.reason === "schema-path-too-long", {
            onTrue: () => "schema-path-too-long" as const,
            onFalse: () => "invalid-schema" as const
          })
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
 * @see {@link decodeJobPayload} for artifact validation and domain decoding
 * @category encoding
 */
export const encodeJobPayload: JobPayloadEncoder = Effect.fnUntraced(function* <S extends Schema.Top>(
  schema: S,
  payload: S["Type"]
) {
  const { ast, checkedUnions } = yield* prepareCodecProjection(schema)
  yield* checkDecodedContainers(payload)
  // Check own marker fields before Schema can rebuild inherited properties.
  yield* project(SchemaAST.toType(schema.ast), payload)

  const encoded = yield* Schema.encodeEffect(
    schema,
    strict
  )(payload).pipe(
    Effect.catchCause((cause) =>
      Effect.failCause(Cause.map(cause, () => new JobPayloadCodecError({ reason: "invalid-schema" })))
    )
  )

  const payloadBytes = yield* canonicalBytes(encoded, maximumJobPayloadBytes, "payload-too-large")
  // Canonicalization can change what wire checks and union selection observe.
  const value = yield* parse(payloadBytes)

  yield* Schema.decodeUnknownEffect(
    Schema.make<Schema.Codec<unknown>>(ast),
    strict
  )(value).pipe(
    Effect.catchCause((cause) =>
      Effect.failCause(Cause.map(cause, () => new JobPayloadCodecError({ reason: "invalid-schema" })))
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

const isCurrentVersion = Schema.is(Schema.Literal(jobPayloadFormatVersion))

const artifactError = (error: unknown) =>
  Match.value(error).pipe(
    Match.when(Match.instanceOf(JobPayloadCodecError), (failure) => failure),
    Match.orElse(() => new JobPayloadCodecError({ reason: "invalid-encoding" }))
  )

const readArtifact = (encoded: EncodedJobPayload) =>
  Effect.suspend(() =>
    Effect.fromResult(
      Result.gen(function* () {
        const valid = yield* Result.try({
          // Foreign getters/proxies can throw even for the typed artifact port.
          try: () =>
            isCurrentVersion(encoded.formatVersion) &&
            encoded.payloadBytes instanceof Uint8Array &&
            encoded.semanticProjectionBytes instanceof Uint8Array,
          catch: artifactError
        })

        yield* Boolean.match(!valid, {
          onTrue: () => Result.fail(new JobPayloadCodecError({ reason: "invalid-encoding" })),
          onFalse: () => Result.succeed(undefined)
        })

        const payloadLength = yield* Result.try({
          try: () => encoded.payloadBytes.byteLength,
          catch: artifactError
        })

        yield* Boolean.match(payloadLength > maximumJobPayloadBytes, {
          onTrue: () => Result.fail(new JobPayloadCodecError({ reason: "payload-too-large" })),
          onFalse: () => Result.succeed(undefined)
        })

        const projectionLength = yield* Result.try({
          try: () => encoded.semanticProjectionBytes.byteLength,
          catch: artifactError
        })

        yield* Boolean.match(projectionLength > maximumJobSemanticProjectionBytes, {
          onTrue: () => Result.fail(new JobPayloadCodecError({ reason: "projection-too-large" })),
          onFalse: () => Result.succeed(undefined)
        })

        // Snapshot before any application service can yield or mutate retained input.
        return yield* Result.try({
          try: () => ({
            payloadBytes: new Uint8Array(encoded.payloadBytes),
            semanticProjectionBytes: new Uint8Array(encoded.semanticProjectionBytes)
          }),
          catch: artifactError
        })
      })
    )
  )

const parse = (bytes: Uint8Array) =>
  Effect.try({
    try: () => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
    catch: () => new JobPayloadCodecError({ reason: "invalid-encoding" })
  }).pipe(
    Effect.flatMap(Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown))),
    Effect.mapError(() => new JobPayloadCodecError({ reason: "invalid-encoding" }))
  )

/**
 * Validates canonical format, bounds, Schema and semantic projection before
 * domain decoding. Requires the Schema's decoding services; fails with
 * JobPayloadCodecError. Consistent projection bytes are not authenticity.
 *
 * @category decoding
 */
export const decodeJobPayload: JobPayloadDecoder = Effect.fnUntraced(function* <S extends Schema.Top>(
  schema: S,
  encoded: EncodedJobPayload
) {
  const snapshot = yield* readArtifact(encoded)
  const { ast, checkedUnions } = yield* prepareCodecProjection(schema)
  const value = yield* parse(snapshot.payloadBytes)
  const payloadBytes = yield* canonicalBytes(value, maximumJobPayloadBytes, "payload-too-large")
  const suppliedProjection = yield* parse(snapshot.semanticProjectionBytes)

  const suppliedBytes = yield* canonicalBytes(
    suppliedProjection,
    maximumJobSemanticProjectionBytes,
    "projection-too-large",
    -1
  )

  yield* Effect.fail(new JobPayloadCodecError({ reason: "invalid-encoding" })).pipe(
    Effect.when(
      Effect.succeed(
        !bytesEqual(payloadBytes, snapshot.payloadBytes) ||
          !bytesEqual(suppliedBytes, snapshot.semanticProjectionBytes)
      )
    )
  )

  yield* Schema.decodeUnknownEffect(
    Schema.make<Schema.Codec<unknown>>(ast),
    strict
  )(value).pipe(
    Effect.catchCause((cause) =>
      Effect.failCause(Cause.map(cause, () => new JobPayloadCodecError({ reason: "invalid-schema" })))
    )
  )

  const projection = yield* project(ast, value, checkedUnions)

  const projectionBytes = yield* canonicalBytes(
    projection,
    maximumJobSemanticProjectionBytes,
    "projection-too-large",
    -1
  )

  yield* Effect.fail(new JobPayloadCodecError({ reason: "projection-mismatch" })).pipe(
    Effect.when(Effect.succeed(!bytesEqual(projectionBytes, snapshot.semanticProjectionBytes)))
  )

  const decoded = yield* Schema.decodeUnknownEffect(
    schema,
    strict
  )(value).pipe(
    Effect.catchCause((cause) =>
      Effect.failCause(Cause.map(cause, () => new JobPayloadCodecError({ reason: "invalid-schema" })))
    )
  )

  yield* checkDecodedContainers(decoded)

  return decoded
})
