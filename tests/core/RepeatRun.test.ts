import { Cause, Clock, DateTime, Deferred, Duration, Effect, Exit, Fiber, Layer, Logger } from "effect"
import { TestClock } from "effect/testing"
import { expect, test } from "vitest"
import * as Repeat from "../../src/JobRepeat.js"

const observedAt = DateTime.makeUnsafe("2040-04-05T05:30:00Z")

const hint = (after: number | null) => ({
  observedAt,
  nextAt: after === null ? null : DateTime.add(observedAt, { milliseconds: after })
})

const fixture = (service: Pick<Repeat.Service, "tick" | "observe">, logs: unknown[] = []) =>
  Layer.mergeAll(
    TestClock.layer(),
    Logger.layer([Logger.make((event) => logs.push(event.message))]),
    Layer.mock(Repeat.JobRepeat, service)
  )

const unknown = new Repeat.JobRepeatError({ reason: "unavailable", commitKnowledge: "Unknown" })

test("publishes immediately, follows storage time, caps idle sleep and stops with its scope", async () => {
  const calls: number[] = []
  const config = { limit: 3, idlePoll: Duration.seconds(2) }

  const layer = fixture({
    tick: (options) =>
      Effect.gen(function* () {
        expect(options.limit).toBe(3)
        calls.push(yield* Clock.currentTimeMillis)

        return []
      }),
    observe: Effect.sync(() => hint([350, 60_000, null][calls.length - 1] ?? null))
  })

  await Effect.runPromise(
    Effect.gen(function* () {
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Effect.forkScoped(Repeat.run(config))
          yield* TestClock.adjust(349)
          expect(calls).toEqual([0])
          config.limit = 9
          yield* TestClock.adjust(4001)
          expect(calls).toEqual([0, 350, 2350, 4350])
        })
      )

      yield* TestClock.adjust(10_000)
      expect(calls).toHaveLength(4)
    }).pipe(Effect.provide(layer))
  )
})

test("backs off on uncertain publication, page or observation failure and locked overdue work", async () => {
  let ticks = 0
  let reads = 0

  const layer = fixture({
    tick: () =>
      Effect.suspend(() => {
        ticks++

        if (ticks === 1) {
          return Effect.succeed([Repeat.Outcome.Failed({ key: "blocked", revision: 1, error: unknown })])
        }

        return ticks === 2 ? Effect.fail(unknown) : Effect.succeed([])
      }),
    observe: Effect.suspend(() => (++reads === 1 ? Effect.fail(unknown) : Effect.succeed(hint(-500))))
  })

  await Effect.runPromise(
    Effect.gen(function* () {
      yield* Effect.forkScoped(Repeat.run({ limit: 1, retryInterval: Duration.millis(250) }))
      yield* TestClock.adjust(999)
      expect(ticks).toBe(4)
      expect(reads).toBe(2)
      yield* TestClock.adjust(1)
      expect(ticks).toBe(5)
    }).pipe(Effect.scoped, Effect.provide(layer))
  )
})

test("idlePoll caps overdue contention but not the delay after a failure", async () => {
  let ticks = 0
  const config = { limit: 1, idlePoll: Duration.millis(75), retryInterval: Duration.seconds(30) }

  const layer = fixture({
    tick: () => Effect.suspend(() => (++ticks === 2 ? Effect.fail(unknown) : Effect.succeed([]))),
    observe: Effect.succeed(hint(-500))
  })

  await Effect.runPromise(
    Effect.gen(function* () {
      yield* Effect.forkScoped(Repeat.run(config))
      yield* TestClock.adjust(74)
      expect(ticks).toBe(1)
      yield* TestClock.adjust(1)
      expect(ticks).toBe(2)
      yield* TestClock.adjust(29_999)
      expect(ticks).toBe(2)
      yield* TestClock.adjust(1)
      expect(ticks).toBe(3)
    }).pipe(Effect.scoped, Effect.provide(layer))
  )
})

test("a later uncertain rollback overrides earlier NotCommitted evidence in sweep warnings", async () => {
  const logs: unknown[] = []

  const rejected = new Repeat.JobRepeatError({
    reason: "invalid-definition",
    commitKnowledge: "NotCommitted"
  })

  const cause = Cause.combine(Cause.fail(rejected), Cause.fail(unknown))

  const layer = fixture(
    {
      tick: () => Effect.failCause(cause),
      observe: Effect.die("unexpected observation")
    },
    logs
  )

  await Effect.runPromise(
    Effect.gen(function* () {
      yield* Effect.forkScoped(Repeat.run({ limit: 1 }))
      yield* TestClock.adjust(1)

      expect(logs).toEqual([
        [
          "effect-jobs repeat scheduler failure",
          { phase: "sweep", reason: "unavailable", commitKnowledge: "Unknown" }
        ]
      ])
    }).pipe(Effect.scoped, Effect.provide(layer))
  )
})

test("never overlaps a slow sweep and interrupts it at shutdown", async () => {
  const entered = Effect.runSync(Deferred.make<void>())
  let started = 0
  let stopped = 0

  const layer = fixture({
    tick: () =>
      Effect.gen(function* () {
        started++
        yield* Deferred.succeed(entered, undefined)

        return yield* Effect.never
      }).pipe(
        Effect.onInterrupt(() =>
          Effect.sync(() => {
            stopped++
          })
        )
      ),
    observe: Effect.die("unexpected observation")
  })

  await Effect.runPromise(
    Effect.gen(function* () {
      yield* Effect.forkScoped(Repeat.run({ limit: 10 }))
      yield* Deferred.await(entered)
      yield* TestClock.adjust(60_000)
      expect(started).toBe(1)
    }).pipe(Effect.scoped, Effect.provide(layer))
  )

  expect(stopped).toBe(1)
})

test("rejects invalid bounds before accessing the store and preserves mixed failures", async () => {
  let calls = 0
  const defect = new Error("provider defect")
  const cause = Cause.combine(Cause.fail(unknown), Cause.die(defect))

  const layer = fixture({
    tick: () => {
      calls++

      return Effect.failCause(cause)
    },
    observe: Effect.die("unexpected observation")
  })

  await Effect.runPromise(
    Effect.gen(function* () {
      for (const options of [
        { limit: 0 },
        { limit: 501 },
        { limit: 1, idlePoll: Duration.nanos(1n) },
        { limit: 1, retryInterval: Duration.zero },
        { limit: 1, idlePoll: Duration.infinity },
        { limit: 1, retryInterval: Duration.days(2) }
      ]) {
        expect(yield* Effect.flip(Repeat.run(options))).toMatchObject({ reason: "invalid-input" })
      }

      expect(calls).toBe(0)
      const fiber = yield* Effect.forkChild(Repeat.run({ limit: 1 }))
      const exit = yield* Fiber.await(fiber)
      expect(Exit.isFailure(exit) && exit.cause.reasons).toEqual(cause.reasons)
      expect(calls).toBe(1)
    }).pipe(Effect.provide(layer))
  )
})
