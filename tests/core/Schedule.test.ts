import { expect, it } from "@effect/vitest"
import * as Boolean from "effect/Boolean"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import * as Operation from "../../src/core/Operation.js"
import * as Schedule from "../../src/core/Schedule.js"
import * as Time from "../../src/core/Time.js"
import { Job, Trigger } from "../../src/index.js"

const target = "00000000-0000-4000-8000-000000000001"
const audit = { key: "key", actor: "actor", reason: "reason" }
const request = { ...audit, action: "Reschedule", target, revision: null, failedChildren: false }
const job = Job.make("Report")

it.effect("rejects missing and competing strategies at the trigger and persisted definition boundaries", () =>
  Effect.gen(function* () {
    const definition = yield* Trigger.make("scheduled", { job, every: 10 }).prepare
    const cron = "0 * * * *"
    const isDefinition = Schema.is(Schedule.Definition)
    expect(isDefinition({ ...definition, every: null, cron })).toBe(true)
    expect(isDefinition({ ...definition, every: null })).toBe(false)
    expect(isDefinition({ ...definition, cron })).toBe(false)
    // @ts-expect-error a JavaScript caller can supply both strategies
    const both = Trigger.make("both", { job, every: 10, cron })
    // @ts-expect-error a JavaScript caller can omit both strategies
    const neither = Trigger.make("neither", { job })

    yield* Effect.forEach(
      [both, neither],
      (trigger) =>
        Effect.gen(function* () {
          expect(yield* Effect.flip(trigger.prepare)).toMatchObject({
            _tag: "Invalid",
            field: "trigger"
          })
        }),
      { discard: true }
    )
  })
)

it.effect.prop(
  "preserves exactly one timing field through request decoding and command construction",
  [Time.Timestamp],
  ([value]) =>
    Effect.gen(function* () {
      const decode = Schema.decodeUnknownEffect(Operation.Request)
      const isRequest = Schema.is(Operation.Request)
      expect(isRequest({ ...request, at: value, delay: value })).toBe(false)
      expect(isRequest({ ...request, at: null, delay: null })).toBe(false)
      expect(isRequest({ ...request, action: "Cancel", at: value, delay: null })).toBe(false)

      expect(Operation.command(yield* decode({ ...request, at: value, delay: null }))).toEqual({
        _tag: "Reschedule",
        schedule: { at: value }
      })

      expect(Operation.command(yield* decode({ ...request, at: null, delay: value }))).toEqual({
        _tag: "Reschedule",
        schedule: { delay: value }
      })
    }),
  { arbitrary: { runs: 100, seed: 713 } }
)

it.effect.prop(
  "relative schedules agree with absolute timestamps and reject overflow",
  [Time.Timestamp, Time.Timestamp],
  ([now, delay]) =>
    Effect.gen(function* () {
      const relative = Time.scheduledAt({ delay }, now)
      const absolute = Time.scheduledAt({ at: now + delay }, now)

      yield* Boolean.match(now + delay > Time.maximum, {
        onTrue: () =>
          Effect.gen(function* () {
            expect(yield* Effect.flip(relative)).toMatchObject({ _tag: "Invalid", field: "delay" })
            expect(yield* Effect.flip(absolute)).toMatchObject({ _tag: "Invalid", field: "at" })
          }),
        onFalse: () =>
          Effect.gen(function* () {
            expect(yield* relative).toBe(now + delay)
            expect(yield* absolute).toBe(now + delay)
          })
      })
    }),
  { arbitrary: { runs: 100, seed: 714 } }
)

it.effect("keeps zero timestamps and rejects missing results on applied run changes", () =>
  Effect.gen(function* () {
    const at = yield* Operation.prepare("Reschedule", target, audit, { at: 0 })
    const delay = yield* Operation.prepare("Reschedule", target, audit, { delay: 0 })
    expect(Operation.command(at)).toMatchObject({ schedule: { at: 0 } })
    expect(Operation.command(delay)).toMatchObject({ schedule: { delay: 0 } })
    const receipt = { request: at, outcome: "Applied", result: null, observedAt: 0 } as const
    expect(Schema.is(Operation.Receipt)(receipt)).toBe(false)

    expect(yield* Effect.flip(Operation.result(receipt))).toMatchObject({
      _tag: "StorageError",
      operation: "decode"
    })
  })
)
