import { Duration, Effect, Layer, Schema } from "effect"
import { TestClock } from "effect/testing"
import { expect, it } from "vitest"
import { Job, Jobs, Retry } from "../../src/index.js"
import * as TestJobs from "../../src/TestJobs.js"

const Work = Job.make("RetryBoundary", { error: Schema.Literal("Fault") })

const layer = Jobs.client(Work).pipe(
  Layer.provideMerge(TestJobs.layer),
  Layer.provideMerge(TestClock.layer())
)

const run = <A, E>(effect: Effect.Effect<A, E, Jobs.Client | Jobs.Store>) =>
  Effect.runPromise(Effect.provide(effect, layer))

const busy = () => Effect.fail(new Job.Transient({}))

it("persists jittered transient backoff and stops after three attempts with a custom domain decision", () =>
  run(
    Effect.gen(function* () {
      const handle = yield* Work.submit()
      const handler = Work.handle(busy, { retry: Retry.make(() => Retry.stop) })
      const drain = Jobs.drain().pipe(Effect.provide(Jobs.worker(handler)))
      let now = 0

      for (const base of [1_000, 2_000]) {
        const report = yield* drain
        expect(report.started).toBe(1)
        const status = yield* handle.status
        expect(status._tag).toBe("Retrying")
        expect(report.nextWakeUp).toBe(status.availableAt)
        const delay = status.availableAt - now
        expect(delay).toBeGreaterThanOrEqual(base * 0.8)
        expect(delay).toBeLessThanOrEqual(base * 1.2)
        yield* TestClock.adjust(delay - 1)
        expect(yield* drain).toMatchObject({ started: 0, nextWakeUp: status.availableAt })
        yield* TestClock.adjust(1)
        now = status.availableAt
      }

      expect((yield* drain).started).toBe(1)
      expect(yield* handle.status).toMatchObject({ _tag: "Failed", failure: "Attempts", attempt: 3 })
    })
  ))

it("respects a single-attempt custom budget even for transient failures", () =>
  run(
    Effect.gen(function* () {
      const handle = yield* Work.submit()
      const handler = Work.handle(busy, { retry: Retry.make(() => Retry.stop, { attempts: 1 }) })
      yield* Jobs.drain().pipe(Effect.provide(Jobs.worker(handler)))
      expect(yield* handle.status).toMatchObject({ _tag: "Failed", failure: "Attempts", attempt: 1 })
    })
  ))

it("honors a smaller shared attempt budget and a provider minimum across failure kinds", () =>
  run(
    Effect.gen(function* () {
      const handler = Work.handle(
        Effect.fn(function* () {
          if ((yield* Job.Current).attempt === 1) {
            return yield* new Job.Transient({ retryAfter: "2 minutes" })
          }

          return yield* Effect.fail("Fault" as const)
        }),
        { retry: Retry.make(() => Retry.after(10), { attempts: 2 }) }
      )

      const handle = yield* Work.submit()
      const drain = Jobs.drain().pipe(Effect.provide(Jobs.worker(handler)))
      expect((yield* drain).nextWakeUp).toBe(120_000)
      yield* TestClock.adjust(120_000)
      yield* drain
      expect(yield* handle.status).toMatchObject({ _tag: "Failed", failure: "Domain", attempt: 2 })
    })
  ))

it("keeps an explicit transient schedule when a domain predicate is attached", () =>
  run(
    Effect.gen(function* () {
      const retry = Retry.fixed({ attempts: 2, delay: 5 }).pipe(Retry.while(() => false))
      const handle = yield* Work.submit()
      const drain = Jobs.drain().pipe(Effect.provide(Jobs.worker(Work.handle(busy, { retry }))))
      expect((yield* drain).nextWakeUp).toBe(5)
      yield* TestClock.adjust(5)
      yield* drain
      expect(yield* handle.status).toMatchObject({ failure: "Attempts", attempt: 2 })
    })
  ))

it("rejects invalid raw duration components and out-of-range submission times", () =>
  run(
    Effect.gen(function* () {
      const invalid: ReadonlyArray<Duration.Input> = [
        NaN,
        Infinity,
        -Infinity,
        -1,
        0.5,
        Number.MIN_VALUE,
        1n,
        [NaN, 0],
        [1, NaN],
        { seconds: 1, milliseconds: NaN },
        { hours: Infinity, minutes: -Infinity },
        253_402_300_800_000
      ]

      for (const delay of invalid) {
        expect(yield* Effect.flip(Work.submit(undefined, { delay }))).toMatchObject({
          _tag: "Invalid",
          field: "delay"
        })
      }

      yield* TestClock.adjust(1)
      const last = yield* Work.submit(undefined, { delay: 253_402_300_799_998 })
      expect((yield* last.status).availableAt).toBe(253_402_300_799_999)

      expect(yield* Effect.flip(Work.submit(undefined, { delay: 253_402_300_799_999 }))).toMatchObject({
        field: "delay"
      })
    })
  ))

it("rejects invalid retry configuration at installation", () =>
  run(
    Effect.gen(function* () {
      for (const retry of [
        Retry.fixed({ attempts: 2, delay: NaN }),
        Retry.fixed({ attempts: 2, delay: 1, maxDelay: 0 }),
        Retry.exponential({ attempts: 2, delay: 1, factor: Infinity }),
        Retry.make(() => Retry.stop, { attempts: 101 }),
        Retry.immediate({ attempts: 1.5 })
      ]) {
        const drain = Jobs.drain().pipe(Effect.provide(Jobs.worker(Work.handle(busy, { retry }))))
        expect((yield* Effect.flip(drain))._tag).toBe("Invalid")
      }
    })
  ))

it("settles invalid dynamic retry delays as InvalidData without another attempt", () =>
  run(
    Effect.gen(function* () {
      const handlers = [
        Work.handle(() => Effect.fail(new Job.Transient({ retryAfter: NaN }))),
        Work.handle(() => Effect.fail("Fault" as const), { retry: Retry.make(() => Retry.after(NaN)) })
      ]

      for (const handler of handlers) {
        const handle = yield* Work.submit()
        yield* Jobs.drain().pipe(Effect.provide(Jobs.worker(handler)))
        expect(yield* handle.status).toMatchObject({ _tag: "Failed", failure: "InvalidData", attempt: 1 })
      }
    })
  ))
