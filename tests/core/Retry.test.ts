import { Duration, Effect, Random, Schema } from "effect"
import { expect, it } from "vitest"
import { Retry } from "../../src/index.js"

const failure = {
  error: "busy",
  attempt: 1,
  firstAttemptAt: 0,
  lastAttemptAt: 0,
  elapsed: 0
}

it("snapshots retry descriptions, validates attempts and rejects non-persistable delays", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const options = { attempts: 100, delay: 25, maxDelay: 100 }
      const retry = Retry.exponential(options)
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
      expect(Schema.decodeSync(json)(Schema.encodeSync(json)(schedule))).toEqual(schedule)

      for (const invalid of [
        options,
        { attempts: 101, delay: 0 },
        { attempts: 1.5, delay: 1 },
        { attempts: 1, delay: -1 },
        { attempts: 2, delay: Duration.infinity },
        { attempts: 2, delay: Duration.nanos(999_999n) },
        { attempts: 2, delay: 1, factor: 0.99 },
        { attempts: 2, delay: 1, factor: Infinity }
      ]) {
        expect((yield* Effect.flip(Retry.resolve(Retry.exponential(invalid))))._tag).toBe("Invalid")
      }
    })
  ))

it("bounds proportional jitter, caps exponential growth and honors a longer provider delay", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const retry = Retry.exponential({ attempts: 5, delay: 100, maxDelay: 350, jitter: true })
      const schedule = yield* Retry.resolve(retry)

      for (const [attempt, lower, upper] of [
        [1, 80, 120],
        [2, 160, 240],
        [3, 280, 350],
        [4, 280, 350]
      ] as const) {
        const context = { ...failure, attempt }

        const samples = yield* Effect.forEach(Array.from({ length: 32 }), () =>
          Retry.delayFor(retry, schedule, context)
        )

        expect(new Set(samples).size).toBeGreaterThan(1)

        for (const sample of samples) {
          expect(Number.isInteger(sample)).toBe(true)
          expect(sample).toBeGreaterThanOrEqual(lower)
          expect(sample).toBeLessThanOrEqual(upper)
        }

        expect(yield* Retry.delayFor(retry, schedule, context, 400)).toBe(400)
      }

      expect(yield* Retry.delayFor(retry, schedule, { ...failure, attempt: 5 }, 400)).toBeNull()
    }).pipe(Random.withSeed("bounded-backoff"))
  ))
