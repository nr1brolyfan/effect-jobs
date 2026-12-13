import { Schema } from "effect"

export const names = ["Communications", "Media", "Commerce", "Private"] as const
export type Observation = typeof Observation.Type
export const Observation = Schema.Struct({
  name: Schema.Literals(names),
  activations: Schema.Int,
  calls: Schema.Int,
  failures: Schema.Int,
  alarm: Schema.Number.pipe(Schema.NullOr),
  scheduledAt: Schema.Number.pipe(Schema.NullOr),
  retryAt: Schema.Number.pipe(Schema.NullOr),
  attempts: Schema.Int,
  progress: Schema.Int.pipe(Schema.NullOr),
  parked: Schema.Boolean
})
