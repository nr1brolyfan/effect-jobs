import * as Data from "effect/Data"
import type * as Effect from "effect/Effect"
import type * as Schema from "effect/Schema"

/**
 * Current canonical encoded payload/projection format discriminator.
 *
 * @category constants
 */
export const jobPayloadFormatVersion = 1
/**
 * Maximum canonical payload size in bytes (64 KiB).
 *
 * @category constants
 */
export const maximumJobPayloadBytes = 65_536
/**
 * Maximum canonical semantic-projection size in bytes (64 KiB).
 *
 * @category constants
 */
export const maximumJobSemanticProjectionBytes = 65_536
/**
 * Maximum marked protected subtrees per payload (16).
 *
 * @category constants
 */
export const maximumProtectedJobPayloadSubtrees = 16
/**
 * Maximum UTF-8 bytes in any JSON Pointer visited by the payload codec (1,024).
 *
 * @category constants
 */
export const maximumJobPayloadSchemaPathBytes = 1_024
/**
 * Maximum payload nesting depth (32).
 *
 * @category constants
 */
export const maximumJobPayloadDepth = 32

/**
 * Validated canonical payload and semantic bytes. Codec executions own their buffers;
 * receivers copy before retention because readonly does not freeze Uint8Array contents.
 *
 * @category models
 */
export interface EncodedJobPayload {
  readonly formatVersion: typeof jobPayloadFormatVersion
  readonly payloadBytes: Uint8Array
  readonly semanticProjectionBytes: Uint8Array
}
/**
 * Codec signature preserving Schema encoding services in the Effect environment.
 *
 * @category models
 */
export type JobPayloadEncoder = <S extends Schema.Top>(
  schema: S,
  payload: S["Type"]
) => Effect.Effect<EncodedJobPayload, JobPayloadCodecError, S["EncodingServices"]>
/**
 * Codec signature preserving Schema decoding services in the Effect environment.
 *
 * @category models
 */
export type JobPayloadDecoder = <S extends Schema.Top>(
  schema: S,
  encoded: EncodedJobPayload
) => Effect.Effect<S["Type"], JobPayloadCodecError, S["DecodingServices"]>

/**
 * Bounded codec failure reason without raw payload or Schema diagnostic inputs.
 *
 * @category errors
 */
export class JobPayloadCodecError extends Data.TaggedError("JobPayloadCodecError")<{
  readonly reason:
    | "invalid-json-value"
    | "invalid-encoding"
    | "invalid-schema"
    | "invalid-protected-value"
    | "payload-too-large"
    | "projection-too-large"
    | "too-many-protected-subtrees"
    | "schema-path-too-long"
    | "payload-too-deep"
    | "projection-mismatch"
}> {}
