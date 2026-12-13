import type { JobOperatorCommand } from "@effect-jobs/playground-contracts/Operators"
import type { SandboxRef } from "@effect-jobs/playground-contracts/Sandbox"
import { Effect, Schema, SchemaGetter, SchemaParser } from "effect"
import { JobAddress } from "effect-jobs/JobIdentity"
import * as Codec from "effect-jobs/JobPayloadCodec"
import * as Definitions from "../../scenarios/Definitions.js"

export class OperatorSourceRejected extends Schema.TaggedError<OperatorSourceRejected>()(
  "OperatorSourceRejected",
  {
    reason: Schema.Literals(["invalid-artifact", "unsupported-catalog"])
  }
) {}
const invalid = () => new OperatorSourceRejected({ reason: "invalid-artifact" })

const byteBuffer = Schema.instanceOf(Uint8Array).pipe(
  Schema.check(Schema.makeFilter((bytes) => bytes.byteLength > 0 && bytes.byteLength <= 65536))
)

const Artifact = Schema.Struct({
  formatVersion: Schema.Literal(1),
  payloadBytes: byteBuffer,
  semanticProjectionBytes: byteBuffer
})

const CatalogRow = Schema.Struct({
  queue: Schema.Unknown.pipe(Schema.optionalKey),
  kind: Schema.Unknown.pipe(Schema.optionalKey),
  version: Schema.Unknown.pipe(Schema.optionalKey)
}).pipe(
  Schema.decodeTo(Schema.toType(JobAddress), {
    decode: SchemaGetter.transformEffect((row) =>
      SchemaParser.decodeUnknownEffect(JobAddress)({
        queue: row.queue,
        name: row.kind,
        version: Number(row.version)
      })
    ),
    encode: SchemaGetter.forbiddenEncoding
  })
)

const ArtifactRow = Schema.Struct({
  format_version: Schema.Unknown.pipe(Schema.optionalKey),
  payload: Schema.Unknown.pipe(Schema.optionalKey),
  projection: Schema.Unknown.pipe(Schema.optionalKey)
}).pipe(
  Schema.decodeTo(Schema.toType(Artifact), {
    decode: SchemaGetter.transformEffect((row) =>
      SchemaParser.decodeUnknownEffect(Artifact)({
        formatVersion: Number(row.format_version),
        payloadBytes: row.payload,
        semanticProjectionBytes: row.projection
      })
    ),
    encode: SchemaGetter.forbiddenEncoding
  })
)

// Includes the whole scoped source/request tuple, with a bounded library operationId.
// This creates a new provider ledger identity; no original acceptance is transferred.
export const producerIdentity = (command: JobOperatorCommand) =>
  Effect.gen(function* () {
    const tuple = new TextEncoder().encode(
      JSON.stringify([
        command.sandbox.sandboxId,
        command.sandbox.generation,
        command.requestId,
        command.jobId
      ])
    )

    const operationId = yield* Effect.tryPromise({
      try: async () =>
        Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", tuple)), (byte) =>
          byte.toString(16).padStart(2, "0")
        ).join(""),
      catch: invalid
    })

    return Object.freeze({
      operation: "playground.operator-redrive",
      operationId,
      slot: "replacement"
    })
  })

export const definition = (row: Readonly<Record<string, unknown>>) =>
  Effect.gen(function* () {
    const definitions = yield* Definitions.Definitions

    const catalog = yield* Schema.decodeUnknownEffect(CatalogRow)(row).pipe(
      Effect.mapError(() => new OperatorSourceRejected({ reason: "unsupported-catalog" }))
    )

    const definition = definitions.definitions.find(
      (candidate) =>
        definitions.catalogFor(candidate).queue === catalog.queue &&
        candidate.name === catalog.name &&
        candidate.version === catalog.version
    )

    if (!definition) {
      return yield* new OperatorSourceRejected({ reason: "unsupported-catalog" })
    }

    return definition
  })

// Read the encoded bytes only. Keep foreign getters and detached buffers
// inside the typed failure boundary; never give callers the driver's buffers.
const decodeArtifact = Schema.decodeUnknownSync(ArtifactRow)

export const artifact = (row: Readonly<Record<string, unknown>>) =>
  Effect.try({
    try: () => {
      const checked = decodeArtifact(row)

      return {
        ...checked,
        payloadBytes: new Uint8Array(checked.payloadBytes),
        semanticProjectionBytes: new Uint8Array(checked.semanticProjectionBytes)
      }
    },
    catch: invalid
  })

// Only command validation opens protected payloads. Detail reads use artifact.
export const validate = (row: Readonly<Record<string, unknown>>, current: SandboxRef) =>
  Effect.gen(function* () {
    const definitions = yield* Definitions.Definitions
    const selected = yield* definition(row)
    const encoded = yield* artifact(row)

    const scoped = (payload: Definitions.Payload) =>
      payload.sandbox.sandboxId === current.sandboxId && payload.sandbox.generation === current.generation

    if (selected === definitions.PrivateDataExport || selected === definitions.SyntheticDocumentExport) {
      const payload = yield* Codec.decodeJobPayload(
        selected === definitions.SyntheticDocumentExport
          ? definitions.SyntheticExportPayload
          : definitions.ExportPayload,
        encoded
      ).pipe(Effect.mapError(invalid))

      if (
        !scoped(payload) ||
        payload.document.subject !== payload.actor ||
        payload.document.tenant !== payload.tenant
      ) {
        return yield* invalid()
      }
    } else {
      const payload = yield* Codec.decodeJobPayload(Definitions.Payload, encoded).pipe(
        Effect.mapError(invalid)
      )

      if (!scoped(payload)) {
        return yield* invalid()
      }
    }

    return selected
  })
