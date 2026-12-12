import { DateTime, Duration, Effect, Result, Schema } from "effect"
import { expect, test } from "vitest"
import * as Producer from "../../src/JobProducer.js"
import * as Queue from "../../src/JobQueue.js"
import { maximumMillis } from "../../src/JobPolicy.js"
import * as Plan from "../../src/internal/repeat/Plan.js"
import * as Scheduler from "../../src/internal/repeat/Scheduler.js"

const now = Date.parse("2026-03-01T10:00:00Z")
const interval = { every: 60_000, firstAt: now }
test("coalesce on the original grid, including equality, and exhaust without overflow", () => {
  expect(Plan.advance(interval, now, now)).toEqual(
    Result.succeed({ at: now, next: now + 60_000 })
  )
  expect(Plan.advance(interval, now, now + 190_000)).toEqual(
    Result.succeed({ at: now + 180_000, next: now + 240_000 })
  )
  expect(Plan.advance(interval, maximumMillis, maximumMillis)).toEqual(
    Result.succeed({ at: maximumMillis, next: null })
  )
  expect(
    Result.isFailure(Plan.first({ ...interval, firstAt: null }, maximumMillis))
  ).toBe(true)
})

test("calendar coalescing uses local wall time with explicit DST overlap policy", () => {
  const rule = { cron: "30 2 * * *", timeZone: "Europe/Warsaw" }
  const before = Date.parse("2026-03-28T01:30:00Z")
  const after = Date.parse("2026-03-30T00:30:00Z")
  // Effect moves a nonexistent wall time forward across the gap.
  const gap = Date.parse("2026-03-29T01:30:00Z")
  expect(Plan.first(rule, before)).toEqual(Result.succeed(gap))
  const inside = Date.parse("2026-03-29T01:15:00Z")
  expect(Plan.first(rule, inside)).toEqual(Result.succeed(gap))
  expect(Plan.advance(rule, before, inside)).toEqual(
    Result.succeed({ at: before, next: gap })
  )
  expect(Plan.advance({ ...rule, cron: "*/15 2 * * *" }, inside, inside)).toEqual(
    Result.succeed({ at: inside, next: gap })
  )
  expect(Plan.advance(rule, gap, gap)).toEqual(Result.succeed({ at: gap, next: after }))
  expect(Plan.advance(rule, before, after)).toEqual(
    Result.succeed({ at: after, next: after + 86_400_000 })
  )
  const early = Date.parse("2026-10-25T00:30:00Z")
  expect(Plan.advance(rule, early, early + 3_600_000)).toEqual(
    Result.succeed({ at: early, next: early + 90_000_000 })
  )
  expect(Result.isFailure(Plan.first({ ...rule, cron: "0 9 31 2 *" }, now))).toBe(true)
  expect(Result.isFailure(Plan.first({ ...rule, timeZone: "invalid/zone" }, now))).toBe(
    true
  )
})

test("a half-hour gap orders a real 02:35 before a shifted 02:25", () => {
  const rule = { cron: "25,35 2 * * *", timeZone: "Australia/Lord_Howe" }
  const normal = Date.parse("2026-10-03T15:35:00Z")
  const shifted = Date.parse("2026-10-03T15:55:00Z")
  const tomorrow = Date.parse("2026-10-04T15:25:00Z")
  expect(Plan.first(rule, Date.parse("2026-10-03T15:15:00Z"))).toEqual(
    Result.succeed(normal)
  )
  expect(Plan.advance(rule, normal, normal)).toEqual(
    Result.succeed({ at: normal, next: shifted })
  )
  expect(Plan.advance(rule, shifted, shifted)).toEqual(
    Result.succeed({ at: shifted, next: tomorrow })
  )
  expect(Plan.advance(rule, normal, Date.parse("2026-10-03T16:10:00Z"))).toEqual(
    Result.succeed({ at: shifted, next: tomorrow })
  )
})

const producer = Effect.runSync(
  Effect.gen(function* () {
    const queue = yield* Queue.make("reports")
    return yield* Producer.make("billing").pipe(
      Producer.withSlot(
        "issue",
        { name: "invoice", version: 1, payload: Schema.String },
        { queue }
      )
    )
  })
)
const id = { key: "invoices", revision: 1 }
const options = { ...id, every: Duration.minutes(1), firstAt: DateTime.makeUnsafe(now) }
const template = { slot: "issue", payload: "april" } as const

test("captured candidates cannot publish through cancellation, replacement or cursor movement", async () => {
  let state: Plan.Row | null = null
  const scheduler = Scheduler.make(
    {
      transact: (_key, _create, decide) =>
        Effect.gen(function* () {
          const change = yield* Effect.fromResult(decide(state, now))
          if (change.save) {
            state = change.save
          }
          return change.value
        }),
      observe: Effect.die("unexpected"),
      select: () => Effect.succeed([{ ...id, next_at: now }])
    },
    100
  )
  const tick = () => Effect.runPromise(scheduler.tick({ limit: 1 }))
  await Effect.runPromise(scheduler.register(producer, options, template))
  expect((await tick())[0]?._tag).toBe("Enqueued")
  expect((await tick())[0]?._tag).toBe("Skipped")
  await Effect.runPromise(scheduler.cancel(id))
  expect((await tick())[0]?._tag).toBe("Skipped")
  await Effect.runPromise(
    scheduler.register(producer, { ...options, revision: 2 }, template)
  )
  expect((await tick())[0]?._tag).toBe("Skipped")
  await expect(
    Effect.runPromise(
      // @ts-expect-error a schedule cannot have two clocks
      scheduler.register(producer, { ...options, cron: "* * * * *" }, template)
    )
  ).rejects.toMatchObject({ reason: "invalid-input" })
  for (const bad of [
    { ...options, every: Duration.nanos(1n) },
    { ...options, key: "BAD" },
    { ...options, revision: 0 }
  ]) {
    await expect(
      Effect.runPromise(scheduler.register(producer, bad, template))
    ).rejects.toMatchObject({ reason: "invalid-input" })
  }
  await expect(Effect.runPromise(scheduler.tick({ limit: 501 }))).rejects.toMatchObject({
    reason: "invalid-input"
  })
})
