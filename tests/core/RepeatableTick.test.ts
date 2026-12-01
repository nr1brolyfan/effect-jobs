import { describe, expect, it } from "vitest"
import * as RepeatableTick from "../../src/internal/RepeatableTick.js"
import { maximumMillis } from "../../src/JobPolicy.js"

describe("repeatable tick planning", () => {
  it("does not materialize an occurrence before it is due", () => {
    expect(
      RepeatableTick.plan({ observedAt: 999, nextTickAt: 1000, intervalMillis: 60 })
    ).toBeUndefined()
  })

  it("materializes an occurrence at its exact due instant", () => {
    expect(
      RepeatableTick.plan({ observedAt: 1000, nextTickAt: 1000, intervalMillis: 60 })
    ).toEqual({ scheduledAt: 1000, nextTickAt: 1060 })
  })

  it("coalesces missed occurrences without shifting the cadence", () => {
    const tick = RepeatableTick.plan({
      observedAt: 1190,
      nextTickAt: 1000,
      intervalMillis: 60
    })
    expect(tick).toEqual({ scheduledAt: 1180, nextTickAt: 1240 })
    expect(
      RepeatableTick.plan({ observedAt: 1250, nextTickAt: 1240, intervalMillis: 60 })
    ).toEqual({ scheduledAt: 1240, nextTickAt: 1300 })
  })

  it("keeps the final representable occurrence and exhausts the schedule", () => {
    expect(
      RepeatableTick.plan({
        observedAt: maximumMillis - 1,
        nextTickAt: maximumMillis - 1,
        intervalMillis: 1
      })
    ).toEqual({ scheduledAt: maximumMillis - 1, nextTickAt: maximumMillis })
    expect(
      RepeatableTick.plan({
        observedAt: maximumMillis,
        nextTickAt: maximumMillis - 1,
        intervalMillis: 1
      })
    ).toEqual({ scheduledAt: maximumMillis, nextTickAt: null })
  })
})
