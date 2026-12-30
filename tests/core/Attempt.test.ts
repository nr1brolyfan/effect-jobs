import { expect, it } from "@effect/vitest"
import { Cause, Deferred, Effect, Exit, Fiber, Layer, Schema, SchemaGetter } from "effect"
import { TestClock } from "effect/testing"
import { Job, Jobs, Retry } from "../../src/index.js"
import * as TestJobs from "../../src/TestJobs.js"

it.effect("closes handler resources with the original exit before classifying the attempt", () => {
  const task = Job.make("Exit", { input: Schema.String, success: Schema.String, error: Schema.String })
  const transient = new Job.Transient({ retryAfter: 500 })
  const defect = new Error("defect")
  const exits: Array<Exit.Exit<unknown, unknown>> = []

  const handler = task.handle(
    Effect.fnUntraced(function* (input) {
      yield* Effect.addFinalizer((exit) =>
        Effect.sync(() => {
          exits.push(exit)
        })
      )

      switch (input) {
        case "domain":
          return yield* Effect.fail("rejected")
        case "defect":
          return yield* Effect.die(defect)
        case "retry":
          return yield* transient
        default:
          return "result"
      }
    })
  )

  const services = Layer.merge(Jobs.client(task), Jobs.worker(handler)).pipe(Layer.provide(TestJobs.layer))

  return Effect.gen(function* () {
    for (const [input, state] of [
      ["success", "Succeeded"],
      ["domain", "Failed"],
      ["defect", "Defected"],
      ["retry", "Retrying"]
    ] as const) {
      const handle = yield* task.submit(input)
      expect(yield* Jobs.drain()).toMatchObject({ started: 1, settled: 1 })
      expect((yield* handle.status)._tag).toBe(state)
    }

    expect(exits.map((exit) => (Exit.isSuccess(exit) ? exit.value : Cause.squash(exit.cause)))).toEqual([
      "result",
      "rejected",
      defect,
      transient
    ])

    expect(exits.map((exit) => exit._tag)).toEqual(["Success", "Failure", "Failure", "Failure"])
    expect(exits.map(Exit.hasDies)).toEqual([false, false, true, false])
  }).pipe(Effect.provide(services))
})

it.effect("closes routing and attempt scopes before settlement and starts backoff after release", () => {
  const events: Array<string> = []

  const record = (event: string) =>
    Effect.sync(() => {
      events.push(event)
    })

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
    for (const [attempt, at, next] of [
      [1, 0, 17],
      [2, 17, 44],
      [3, 44, 76],
      [4, 76, null]
    ] as const) {
      const fiber = yield* Jobs.drain().pipe(Effect.forkChild)
      yield* TestClock.adjust(6)
      expect(yield* run.status).toMatchObject({ _tag: "Running", attempt, lastAttemptAt: at })
      yield* TestClock.adjust(1)
      expect(yield* Fiber.join(fiber)).toMatchObject({ started: 1, settled: 1 })

      expect(events.splice(0)).toEqual([
        ...(attempt === 1 ? ["decode", "close decoder"] : []),
        "decode",
        `start ${attempt}`,
        `release ${attempt}`,
        "close decoder"
      ])

      if (next !== null) {
        expect(yield* run.status).toMatchObject({ _tag: "Retrying", availableAt: next })
        yield* TestClock.adjust(next - at - 8)
        expect((yield* Jobs.drain()).started).toBe(0)
        yield* TestClock.adjust(1)
      }
    }

    expect(yield* Effect.flip(run.await)).toMatchObject({ reason: "Attempts" })
  }).pipe(Effect.provide(services))
})

it.effect(
  "releases local resources on interruption and fences the shared permit until exact lease expiry",
  () =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>()
      const task = Job.make("Exclusive")
      let active = 0

      const handler = task.handle(
        Effect.fn(function* () {
          const current = yield* Job.Current

          yield* Effect.acquireRelease(
            Effect.sync(() => {
              active++
            }),
            () =>
              Effect.sync(() => {
                active--
              })
          )

          if (current.attempt === 1) {
            yield* Deferred.succeed(entered, undefined)

            return yield* Effect.never
          }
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
        expect(active).toBe(1)
        yield* Fiber.interrupt(fiber)
        expect(Exit.hasInterrupts(yield* Fiber.await(fiber))).toBe(true)
        expect(active).toBe(0)
        const second = yield* task.submit()
        yield* TestClock.adjust(99)
        expect(yield* Jobs.drain()).toMatchObject({ started: 0, recovered: 0 })
        expect((yield* second.status).attempt).toBe(0)
        yield* second.cancel
        yield* TestClock.adjust(1)
        expect(yield* Jobs.drain()).toMatchObject({ started: 1, recovered: 1, settled: 1 })
        expect(yield* first.status).toMatchObject({ _tag: "Succeeded", attempt: 2 })
        expect(active).toBe(0)
      }).pipe(Effect.provide(services))
    })
)
