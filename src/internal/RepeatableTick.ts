import { maximumMillis } from "../JobPolicy.js"

interface TickInput {
  readonly observedAt: number
  readonly nextTickAt: number
  readonly intervalMillis: number
}

/** Inputs are validated positive durable milliseconds. Sample observedAt after serializing the schedule. */
export const plan = (input: TickInput) => {
  if (input.observedAt < input.nextTickAt) {
    return undefined
  }

  const overdueBy = input.observedAt - input.nextTickAt
  const scheduledAt = input.observedAt - (overdueBy % input.intervalMillis)
  const nextTickAt =
    input.intervalMillis <= maximumMillis - scheduledAt
      ? scheduledAt + input.intervalMillis
      : null
  return { scheduledAt, nextTickAt }
}
