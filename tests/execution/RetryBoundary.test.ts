import { expect, it } from "@effect/vitest"
import * as Boolean from "effect/Boolean"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import * as TestClock from "effect/testing/TestClock"
import { Job, Jobs, Retry } from "../../src/index.ts"
import * as TestJobs from "../../src/TestJobs.ts"

const Work = Job.make("RetryBoundary", { error: Schema.Literal("Fault") })

const layer = Jobs.client(Work).pipe(Layer.provideMerge(TestJobs.layer))

const busy = () => Effect.fail(new Job.Transient({}))

it.effect("uses monotonic handler duration and the settlement wall clock for retry", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(1_000)
    const handle = yield* Work.submit()

    const handler = Work.handle(
      () =>
        TestClock.adjust(50).pipe(
          Effect.andThen(TestClock.setTime(900)),
          Effect.andThen(Effect.fail("Fault" as const))
        ),
      { retry: Retry.make(({ elapsed }) => Retry.after(elapsed)) }
    )

    yield* Jobs.drain({ limit: 1 }).pipe(Effect.provide(Jobs.worker(handler)))
    expect(yield* handle.status).toMatchObject({ _tag: "Retrying", updatedAt: 900, availableAt: 950 })
  }).pipe(Effect.provide(layer))
)

it.effect(
  "persists jittered transient backoff and stops after three attempts with a custom domain decision",
  () =>
    Effect.gen(function* () {
      const handle = yield* Work.submit()
      const handler = Work.handle(busy, { retry: Retry.make(() => Retry.stop) })
      const drain = Jobs.drain().pipe(Effect.provide(Jobs.worker(handler)))

      yield* Effect.reduce(
        [1_000, 2_000],
        () => 0,
        Effect.fn(function* (now: number, base: number) {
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

          return status.availableAt
        })
      )

      expect((yield* drain).started).toBe(1)

      expect(yield* handle.status).toMatchObject({
        _tag: "Failed",
        failure: "Attempts",
        attempt: 3
      })
    }).pipe(Effect.provide(layer))
)

it.effect("respects a single-attempt custom budget even for transient failures", () =>
  Effect.gen(function* () {
    const handle = yield* Work.submit()
    const handler = Work.handle(busy, { retry: Retry.make(() => Retry.stop, { attempts: 1 }) })
    yield* Jobs.drain().pipe(Effect.provide(Jobs.worker(handler)))
    expect(yield* handle.status).toMatchObject({ _tag: "Failed", failure: "Attempts", attempt: 1 })
  }).pipe(Effect.provide(layer))
)

it.effect("honors a smaller shared attempt budget and a provider minimum across failure kinds", () =>
  Effect.gen(function* () {
    const handler = Work.handle(
      Effect.fn(function* () {
        return yield* Boolean.match((yield* Job.Current).attempt === 1, {
          onTrue: () => Effect.fail(new Job.Transient({ retryAfter: "2 minutes" })),
          onFalse: () => Effect.fail("Fault" as const)
        })
      }),
      { retry: Retry.make(() => Retry.after(10), { attempts: 2 }) }
    )

    const handle = yield* Work.submit()
    const drain = Jobs.drain().pipe(Effect.provide(Jobs.worker(handler)))
    expect((yield* drain).nextWakeUp).toBe(120_000)
    yield* TestClock.adjust(120_000)
    yield* drain
    expect(yield* handle.status).toMatchObject({ _tag: "Failed", failure: "Domain", attempt: 2 })
  }).pipe(Effect.provide(layer))
)

it.effect("keeps an explicit transient schedule when a domain predicate is attached", () =>
  Effect.gen(function* () {
    const retry = Retry.fixed({ attempts: 2, delay: 5 }).pipe(Retry.while(() => false))
    const handle = yield* Work.submit()
    const drain = Jobs.drain().pipe(Effect.provide(Jobs.worker(Work.handle(busy, { retry }))))
    expect((yield* drain).nextWakeUp).toBe(5)
    yield* TestClock.adjust(5)
    yield* drain
    expect(yield* handle.status).toMatchObject({ failure: "Attempts", attempt: 2 })
  }).pipe(Effect.provide(layer))
)

it.effect("rejects invalid raw duration components and out-of-range submission times", () =>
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

    yield* Effect.forEach(
      invalid,
      (delay) =>
        Effect.gen(function* () {
          expect(yield* Effect.flip(Work.submit(undefined, { delay }))).toMatchObject({
            _tag: "Invalid",
            field: "delay"
          })
        }),
      { discard: true }
    )

    yield* TestClock.adjust(1)
    const last = yield* Work.submit(undefined, { delay: 253_402_300_799_998 })
    expect((yield* last.status).availableAt).toBe(253_402_300_799_999)

    expect(yield* Effect.flip(Work.submit(undefined, { delay: 253_402_300_799_999 }))).toMatchObject({
      field: "delay"
    })
  }).pipe(Effect.provide(layer))
)

it.effect("rejects invalid retry configuration at installation", () =>
  Effect.gen(function* () {
    yield* Effect.forEach(
      [
        Retry.fixed({ attempts: 2, delay: NaN }),
        Retry.fixed({ attempts: 2, delay: 1, maxDelay: 0 }),
        Retry.exponential({ attempts: 2, delay: 1, factor: Infinity }),
        Retry.make(() => Retry.stop, { attempts: 101 }),
        Retry.immediate({ attempts: 1.5 })
      ],
      (retry) =>
        Effect.gen(function* () {
          const drain = Jobs.drain().pipe(Effect.provide(Jobs.worker(Work.handle(busy, { retry }))))
          expect((yield* Effect.flip(drain))._tag).toBe("Invalid")
        }),
      { discard: true }
    )
  }).pipe(Effect.provide(layer))
)

it.effect("settles invalid dynamic retry delays as InvalidData without another attempt", () =>
  Effect.gen(function* () {
    const handlers = [
      Work.handle(() => Effect.fail(new Job.Transient({ retryAfter: NaN }))),
      Work.handle(() => Effect.fail("Fault" as const), {
        retry: Retry.make(() => Retry.after(NaN))
      })
    ]

    yield* Effect.forEach(
      handlers,
      (handler) =>
        Effect.gen(function* () {
          const handle = yield* Work.submit()
          yield* Jobs.drain().pipe(Effect.provide(Jobs.worker(handler)))

          expect(yield* handle.status).toMatchObject({
            _tag: "Failed",
            failure: "InvalidData",
            attempt: 1
          })
        }),
      { discard: true }
    )
  }).pipe(Effect.provide(layer))
)
