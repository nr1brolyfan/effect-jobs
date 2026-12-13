import * as Schema from "effect/Schema"

// Raw SELECT * observations, independent of the product's snapshot decoder.
export type Row = typeof Row.Type

export const Row = Schema.Struct({
  jobId: Schema.String,
  queue: Schema.String,
  name: Schema.String,
  version: Schema.Int,
  operation: Schema.String,
  operationId: Schema.String,
  slot: Schema.String,
  policy: Schema.String,
  state: Schema.String,
  initialAvailableAt: Schema.Int.pipe(Schema.NullOr),
  availableAt: Schema.Int,
  createdAt: Schema.Int,
  updatedAt: Schema.Int,
  finalizedAttempts: Schema.Int,
  stalledCount: Schema.Int,
  lifecycleVersion: Schema.Int,
  leaseToken: Schema.String.pipe(Schema.NullOr),
  leaseExpiresAt: Schema.Int.pipe(Schema.NullOr),
  completedAt: Schema.Int.pipe(Schema.NullOr),
  lastFailureCode: Schema.String.pipe(Schema.NullOr),
  finalizationReceipt: Schema.String.pipe(Schema.NullOr)
})
