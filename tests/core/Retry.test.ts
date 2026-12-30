import { expect, it } from "@effect/vitest"
import * as Arr from "effect/Array"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Random from "effect/Random"
import * as Schema from "effect/Schema"
import { Retry } from "../../src/index.js"

const failure = {
  error: "busy",
  attempt: 1,
  firstAttemptAt: 0,
  lastAttemptAt: 0,
  elapsed: 0
}

it.effect("snapshots retry descriptions, validates attempts and rejects non-persistable delays", () =>
  Effect.gen(function* () {
    const options = { attempts: 100, delay: 25, maxDelay: 100 }
    const retry = Retry.exponential(options)
    // oxlint-disable-next-line effect-jobs/no-mutation -- Verify the retry snapshot survives changes to caller options.
    options.attempts = 0
    expect(Object.isFrozen(retry)).toBe(true)
    expect(Object.isFrozen(retry.options)).toBe(true)
    const schedule = yield* Retry.resolve(retry)

    expect(schedule).toEqual({
      attempts: 100,
      delay: 25,
      maxDelay: 100,
      factor: 2,
      jitter: false,
      custom: false
    })

    const json = Schema.fromJsonString(Retry.Schedule)
    const encoded = yield* Schema.encodeEffect(json)(schedule)
    expect(yield* Schema.decodeEffect(json)(encoded)).toEqual(schedule)

    yield* Effect.forEach(
      [
        options,
        { attempts: 101, delay: 0 },
        { attempts: 1.5, delay: 1 },
        { attempts: 1, delay: -1 },
        { attempts: 2, delay: Duration.infinity },
        { attempts: 2, delay: Duration.nanos(999_999n) },
        { attempts: 2, delay: 1, factor: 0.99 },
        { attempts: 2, delay: 1, factor: Infinity }
      ],
      (invalid) =>
        Effect.gen(function* () {
          expect((yield* Effect.flip(Retry.resolve(Retry.exponential(invalid))))._tag).toBe("Invalid")
        }),
      { discard: true }
    )
  })
)

it.effect("bounds proportional jitter, caps exponential growth and honors a longer provider delay", () =>
  Effect.gen(function* () {
    const retry = Retry.exponential({ attempts: 5, delay: 100, maxDelay: 350, jitter: true })
    const schedule = yield* Retry.resolve(retry)

    yield* Effect.forEach(
      [
        [1, 80, 120],
        [2, 160, 240],
        [3, 280, 350],
        [4, 280, 350]
      ] as const,
      ([attempt, lower, upper]) =>
        Effect.gen(function* () {
          const context = { ...failure, attempt }

          const samples = yield* Effect.forEach(Arr.range(1, 32), () =>
            Retry.delayFor(retry, schedule, context)
          )

          expect(new Set(samples).size).toBeGreaterThan(1)

          Arr.forEach(samples, (sample) => {
            expect(Number.isInteger(sample)).toBe(true)
            expect(sample).toBeGreaterThanOrEqual(lower)
            expect(sample).toBeLessThanOrEqual(upper)
          })

          expect(yield* Retry.delayFor(retry, schedule, context, 400)).toBe(400)
        }),
      { discard: true }
    )

    expect(yield* Retry.delayFor(retry, schedule, { ...failure, attempt: 5 }, 400)).toBeNull()
  }).pipe(Random.withSeed("bounded-backoff"))
)
