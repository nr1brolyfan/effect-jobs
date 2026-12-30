import { expect, it } from "@effect/vitest"
import * as Array from "effect/Array"
import * as Cause from "effect/Cause"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Layer from "effect/Layer"
import * as Match from "effect/Match"
import * as Number from "effect/Number"
import * as Ref from "effect/Ref"
import * as Schema from "effect/Schema"
import * as SchemaGetter from "effect/SchemaGetter"
import * as TestClock from "effect/testing/TestClock"
import { Job, Jobs, Retry } from "../../src/index.js"
import * as TestJobs from "../../src/TestJobs.js"

it.effect("closes handler resources with the original exit before classifying the attempt", () => {
  const task = Job.make("Exit", {
    input: Schema.String,
    success: Schema.String,
    error: Schema.String
  })

  const transient = new Job.Transient({ retryAfter: 500 })
  const defect = new Error("defect")
  const recorded = Ref.makeUnsafe<ReadonlyArray<Exit.Exit<unknown, unknown>>>([])

  const handler = task.handle(
    Effect.fnUntraced(function* (input) {
      yield* Effect.addFinalizer((exit) => Ref.update(recorded, Array.append(exit)))

      return yield* Match.value(input).pipe(
        Match.when("domain", () => Effect.fail("rejected")),
        Match.when("defect", () => Effect.die(defect)),
        Match.when("retry", () => Effect.fail(transient)),
        Match.orElse(() => Effect.succeed("result"))
      )
    })
  )

  const services = Layer.merge(Jobs.client(task), Jobs.worker(handler)).pipe(Layer.provide(TestJobs.layer))

  return Effect.gen(function* () {
    yield* Effect.forEach(
      [
        ["success", "Succeeded"],
        ["domain", "Failed"],
        ["defect", "Defected"],
        ["retry", "Retrying"]
      ] as const,
      ([input, state]) =>
        Effect.gen(function* () {
          const handle = yield* task.submit(input)
          expect(yield* Jobs.drain()).toMatchObject({ started: 1, settled: 1 })
          expect((yield* handle.status)._tag).toBe(state)
        }),
      { discard: true }
    )

    const exits = yield* Ref.get(recorded)

    expect(
      Array.map(exits, (exit) => Exit.match(exit, { onSuccess: (value) => value, onFailure: Cause.squash }))
    ).toEqual(["result", "rejected", defect, transient])

    expect(Array.map(exits, (exit) => exit._tag)).toEqual(["Success", "Failure", "Failure", "Failure"])
    expect(Array.map(exits, Exit.hasDies)).toEqual([false, false, true, false])
  }).pipe(Effect.provide(services))
})

it.effect("closes routing and attempt scopes before settlement and starts backoff after release", () => {
  const events = Ref.makeUnsafe<ReadonlyArray<string>>([])
  const record = (event: string) => Ref.update(events, Array.append(event))

  const input = Schema.String.pipe(
    Schema.decodeTo(Schema.String, {
      decode: SchemaGetter.transformEffect((value) =>
        Effect.acquireRelease(Effect.as(record("decode"), value), () => record("close decoder"))
      ),
      encode: SchemaGetter.transform(String)
    })
  )

  const task = Job.make("Retry", { input })

  const handler = task.handle(
    Effect.fn(function* () {
      const current = yield* Job.Current

      yield* Effect.acquireRelease(record(`start ${current.attempt}`), () =>
        Effect.andThen(Effect.sleep(7), record(`release ${current.attempt}`))
      )

      return yield* new Job.Transient({})
    }),
    { retry: Retry.exponential({ attempts: 4, delay: 10, factor: 2, maxDelay: 25 }) }
  )

  const services = Layer.merge(Jobs.client(task), Jobs.worker(handler)).pipe(Layer.provide(TestJobs.layer))

  return Effect.gen(function* () {
    const run = yield* task.submit("input")

    // Absolute storage times: each release takes 7 ms, then the backoffs are 10, 20, 25 ms.
    yield* Effect.forEach(
      [
        [1, 0, 17, ["decode", "close decoder"]],
        [2, 17, 44, []],
        [3, 44, 76, []],
        [4, 76, null, []]
      ] as const,
      ([attempt, at, next, initialEvents]) =>
        Effect.gen(function* () {
          const fiber = yield* Jobs.drain().pipe(Effect.forkChild)
          yield* TestClock.adjust(6)
          expect(yield* run.status).toMatchObject({ _tag: "Running", attempt, lastAttemptAt: at })
          yield* TestClock.adjust(1)
          expect(yield* Fiber.join(fiber)).toMatchObject({ started: 1, settled: 1 })

          expect(yield* Ref.getAndSet(events, [])).toEqual([
            ...initialEvents,
            "decode",
            `start ${attempt}`,
            `release ${attempt}`,
            "close decoder"
          ])

          yield* Match.value(next).pipe(
            Match.when(null, () => Effect.void),
            Match.orElse((next) =>
              Effect.gen(function* () {
                expect(yield* run.status).toMatchObject({ _tag: "Retrying", availableAt: next })
                yield* TestClock.adjust(next - at - 8)
                expect((yield* Jobs.drain()).started).toBe(0)
                yield* TestClock.adjust(1)
              })
            )
          )
        }),
      { discard: true }
    )

    expect(yield* Effect.flip(run.await)).toMatchObject({ reason: "Attempts" })
  }).pipe(Effect.provide(services))
})

it.effect(
  "releases local resources on interruption and fences the shared permit until exact lease expiry",
  () =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>()
      const task = Job.make("Exclusive")
      const active = yield* Ref.make(0)

      const handler = task.handle(
        Effect.fn(function* () {
          const current = yield* Job.Current

          yield* Effect.acquireRelease(Ref.update(active, Number.increment), () =>
            Ref.update(active, Number.decrement)
          )

          yield* Effect.when(
            Effect.andThen(Deferred.succeed(entered, undefined), Effect.never),
            Effect.succeed(current.attempt === 1)
          )
        }),
        { concurrency: 1 }
      )

      const services = Layer.merge(
        Jobs.client(task),
        Jobs.worker(handler, { lease: 100, heartbeat: 30 })
      ).pipe(Layer.provide(TestJobs.layer))

      yield* Effect.gen(function* () {
        const first = yield* task.submit()
        const fiber = yield* Jobs.drain({ limit: 1 }).pipe(Effect.forkChild)
        yield* Deferred.await(entered)
        expect(yield* Ref.get(active)).toBe(1)
        yield* Fiber.interrupt(fiber)
        expect(Exit.hasInterrupts(yield* Fiber.await(fiber))).toBe(true)
        expect(yield* Ref.get(active)).toBe(0)
        const second = yield* task.submit()
        yield* TestClock.adjust(99)
        expect(yield* Jobs.drain()).toMatchObject({ started: 0, recovered: 0 })
        expect((yield* second.status).attempt).toBe(0)
        yield* second.cancel
        yield* TestClock.adjust(1)
        expect(yield* Jobs.drain()).toMatchObject({ started: 1, recovered: 1, settled: 1 })
        expect(yield* first.status).toMatchObject({ _tag: "Succeeded", attempt: 2 })
        expect(yield* Ref.get(active)).toBe(0)
      }).pipe(Effect.provide(services))
    })
)
