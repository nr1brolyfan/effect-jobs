import type { Effect, Types } from "effect"
import type { JobPayloadCodecError } from "effect-jobs/JobContract"
import * as Codec from "effect-jobs/JobPayloadCodec"
import type { DocumentKeys } from "../../src/scenarios/PrivateDocument.js"
import * as Definitions from "../../src/scenarios/Definitions.js"

declare const definitions: Definitions.Setup
declare const payload: Definitions.ExportPayload
export const encoded = Codec.encodeJobPayload(definitions.ExportPayload, payload)

type Assert<T extends true> = T
export type EncodingKeys = Assert<
  Types.Equals<Effect.Services<typeof encoded>, DocumentKeys>
>
export type EncodingError = Assert<
  Types.Equals<Effect.Error<typeof encoded>, JobPayloadCodecError>
>

export const invalidSlot = definitions.Producer.enqueue({
  operationId: "synthetic",
  // @ts-expect-error Producer slots are closed application declarations.
  slot: "real-payment",
  // @ts-expect-error A closed slot payload must satisfy one declared job.
  payload: {}
})

// @ts-expect-error Private export always requires a decoded typed document.
export const missingDocument: Definitions.ExportPayload = {} as Definitions.Payload
