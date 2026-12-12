import { describe, expect, it } from "vitest"
import { countdown } from "../../../playground/src/features/jobs/RetryTime.js"
import { formatDateTime } from "../../../playground/src/ui/DateTimeFormat.js"

// Historical arithmetic contract. The production details surface currently
// renders the shared timestamp component and does not call countdown.
describe("standalone retry countdown helper", () => {
  it("counts down from the persisted timestamp without rounding down early", () => {
    expect(countdown(38_001, 0)).toBe("In 39s")
    expect(countdown(38_000, 0)).toBe("In 38s")
    expect(countdown(61_000, 0)).toBe("In 1m 1s")
    expect(countdown(3_661_000, 0)).toBe("In 1h 1m 1s")
  })

  it("describes eligibility, never claiming that a worker has started", () => {
    expect(countdown(1000, 999)).toBe("In 1s")
    expect(countdown(1000, 1000)).toBe("Eligible now · waiting for a worker")
    expect(countdown(1000, 2000)).toBe("Eligible now · waiting for a worker")
  })
})

it("preserves the retry availability instant in the shared timestamp formatter", () => {
  const iso = "2026-10-12T09:42:15.123Z"

  const formatted = formatDateTime(Date.parse(iso), {
    locale: "en-GB",
    timeZone: "Europe/Warsaw"
  })

  expect(formatted?.compact).toContain("11:42:15")
  expect(formatted?.local).toContain("11:42:15.123 GMT+02:00")
  expect(formatted?.timeZone).toBe("Europe/Warsaw")
  expect(formatted?.iso).toBe(iso)
})
