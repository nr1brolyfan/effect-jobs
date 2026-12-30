import { expect, it, vi } from "@effect/vitest"
import * as Clock from "effect/Clock"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Layer from "effect/Layer"
import * as Match from "effect/Match"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as SchemaGetter from "effect/SchemaGetter"
import * as SchemaIssue from "effect/SchemaIssue"
import * as TestClock from "effect/testing/TestClock"
import { Job, Jobs } from "../../src/index.ts"
import * as Engine from "../../src/storage/Engine.ts"
import * as Memory from "../../src/storage/Memory.ts"

// Simulate a wall-clock jump without running the worker's heartbeat timer.
const fixture = Effect.gen(function* () {
  const { client, queries } = yield* Memory.make
  const wall = yield* TestClock.make()
  const timers = yield* Clock.Clock

  const meter: (typeof queries)["meter"] = Effect.fnUntraced(function* (initial) {
    const current = yield* queries.meter(initial)

    yield* wall.adjust(200).pipe(Effect.when(Effect.succeed(initial.algorithm === "fixed-window")))

    return current
  })

  const storage = yield* Engine.make({
    client,
    queries: {
      ...queries,
      meter
    }
  })

  const advance = (at: number) => wall.setTime(at)

  const sleep: (typeof timers)["sleep"] = (duration) => timers.sleep(duration)

  return {
    layer: Layer.merge(Layer.succeed(Jobs.Store, storage), Layer.succeed(Clock.Clock, { ...wall, sleep })),
    advance
  }
})

it.effect("samples time after all meter locks and skips elapsed deadlines without charging limits", () =>
  Effect.gen(function* () {
    const { layer } = yield* fixture
    const Work = Job.make("MeterWait")
    const invoke = vi.fn(() => Effect.void)

    const handler = Work.handle(invoke, {
      concurrency: 1,
      rateLimit: { limit: 1, per: 1000, algorithm: "fixed-window" }
    })

    yield* Effect.gen(function* () {
      const late = yield* Work.submit(undefined, { deadline: 200 })
      const ready = yield* Work.submit()
      expect(yield* Jobs.drain()).toMatchObject({ started: 1, settled: 1 })
      expect(yield* late.status).toMatchObject({ attempt: 0 })
      expect(yield* ready.status).toMatchObject({ _tag: "Succeeded", lastAttemptAt: 400 })
      expect(invoke).toHaveBeenCalledTimes(1)
    }).pipe(
      Effect.provide(
        Layer.merge(Jobs.client(Work), Jobs.worker(handler, { capacity: 1, lease: 100 })).pipe(
          Layer.provideMerge(layer)
        )
      )
    )
  })
)

it.effect.each([
  [99, "Expired", null],
  [100, "Expired", null],
  [101, "Failed", "InvalidData"]
] as const)("checks deadline %i when invalid routing finishes at 100", ([deadline, state, failure]) =>
  Effect.gen(function* () {
    const { layer, advance } = yield* fixture

    const input = Schema.String.pipe(
      Schema.decodeTo(Schema.String, {
        decode: SchemaGetter.transformEffect(() =>
          Effect.andThen(advance(100), Effect.fail(new SchemaIssue.InvalidValue()))
        ),
        encode: SchemaGetter.passthrough()
      })
    )

    const Work = Job.make("InvalidRoute", { input })
    const invoke = vi.fn(() => Effect.void)

    yield* Effect.gen(function* () {
      const handle = yield* Work.submit("input", { deadline })
      expect(yield* Jobs.drain()).toMatchObject({ started: 0, recovered: 0, nextWakeUp: null })
      expect(yield* handle.status).toMatchObject({ _tag: state, failure, attempt: 0, updatedAt: 100 })
      expect(yield* Effect.flip(handle.await)).toMatchObject({ reason: failure ?? state })
      expect(invoke).not.toHaveBeenCalled()
    }).pipe(
      Effect.provide(
        Layer.merge(Jobs.client(Work), Jobs.worker(Work.handle(invoke))).pipe(Layer.provideMerge(layer))
      )
    )
  })
)

it.effect("lets a started handler check cancellation, renew late and settle after expiry", () =>
  Effect.gen(function* () {
    const { layer, advance } = yield* fixture
    const timers = yield* TestClock.testClockWith(Effect.succeed)
    const Work = Job.make("SlowHeartbeat")
    const gate = yield* Deferred.make<void>()
    const finish = yield* Deferred.make<void>()

    const handler = Work.handle(() =>
      Effect.gen(function* () {
        const current = yield* Job.Current
        yield* advance(110)
        yield* current.checkCancellation
        yield* current.progress({ completed: 1, total: 1 })
        yield* Deferred.succeed(gate, undefined)
        yield* Deferred.await(finish)
      })
    )

    yield* Effect.gen(function* () {
      const handle = yield* Work.submit()
      const drain = yield* Effect.forkChild(Jobs.drain({ limit: 1 }))
      yield* Deferred.await(gate)
      yield* timers.adjust(30)
      expect(yield* handle.status).toMatchObject({ _tag: "Running", leaseUntil: 210 })
      yield* advance(211)
      yield* Deferred.succeed(finish, undefined)
      expect(yield* Fiber.join(drain)).toMatchObject({ started: 1, settled: 1 })
      expect(yield* handle.status).toMatchObject({ _tag: "Succeeded", recoveries: 0 })
    }).pipe(
      Effect.provide(
        Layer.merge(Jobs.client(Work), Jobs.worker(handler, { lease: 100, heartbeat: 30 })).pipe(
          Layer.provideMerge(layer)
        )
      )
    )
  })
)

it.effect.each([
  ["Expired", { deadline: 500 }, 1, "Expired", null],
  ["Paused", {}, 1, "Paused", null],
  ["Cancelled", {}, 1, "Cancelled", null],
  ["Overdue heartbeat", {}, 0, "Running", 60_000],
  ["Lost", {}, 0, "Running", 60_000]
] as const)("checks for %s during preparation", ([outcome, options, settled, status, leaseUntil]) =>
  Effect.gen(function* () {
    const { layer, advance } = yield* fixture
    const timers = yield* TestClock.testClockWith(Effect.succeed)
    const decoding = yield* Deferred.make<void>()
    const resume = yield* Deferred.make<void>()
    const invoke = vi.fn(() => Effect.void)

    const input = Schema.String.pipe(
      Schema.decodeTo(Schema.String, {
        decode: SchemaGetter.transformEffect(
          Effect.fnUntraced(function* (value: string) {
            yield* Deferred.succeed(decoding, undefined).pipe(
              Effect.andThen(Deferred.await(resume)),
              Effect.when(Effect.serviceOption(Job.Current).pipe(Effect.map(Option.isSome)))
            )

            return value
          })
        ),
        encode: SchemaGetter.passthrough()
      })
    )

    const Work = Job.make("SlowDecode", { input })

    yield* Effect.gen(function* () {
      const handle = yield* Work.submit("input", options)
      const drain = yield* Effect.forkChild(Jobs.drain({ limit: 1 }))
      yield* Deferred.await(decoding)

      yield* Match.value(outcome).pipe(
        Match.when("Paused", () => handle.pause),
        Match.when("Cancelled", () => handle.cancel),
        Match.when("Expired", () => advance(500)),
        Match.when("Overdue heartbeat", () => Effect.andThen(advance(60_000), timers.adjust(20_000))),
        Match.when("Lost", () => advance(60_000)),
        Match.exhaustive
      )

      yield* Deferred.succeed(resume, undefined)
      expect(yield* Fiber.join(drain)).toMatchObject({ started: 1, settled })
      expect(yield* handle.status).toMatchObject({ _tag: status, leaseUntil })
      expect(invoke).not.toHaveBeenCalled()
    }).pipe(
      Effect.provide(
        Layer.merge(Jobs.client(Work), Jobs.worker(Work.handle(invoke))).pipe(Layer.provideMerge(layer))
      )
    )
  })
)
