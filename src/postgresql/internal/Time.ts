import { Clock, Effect, Schema } from "effect"
import { EpochMillis } from "../../JobPolicy.js"
import { JobStoreProtocolError } from "../../JobStore.js"

export const currentTimeMillis = Clock.currentTimeMillis.pipe(
  Effect.flatMap(Schema.decodeEffect(EpochMillis)),
  Effect.mapError(() => new JobStoreProtocolError({ reason: "invalid-artifact" }))
)
