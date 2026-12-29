import { Deferred, Effect, Fiber, Layer, Option, Schema, SchemaGetter } from "effect"
import { TestClock } from "effect/testing"
import { expect, it, vi } from "vitest"
import { Job, Jobs } from "../../src/index.js"
import * as Engine from "../../src/storage/Engine.js"
import * as Memory from "../../src/storage/Memory.js"

// Advance storage time independently of the worker's heartbeat timer.
const fixture = Effect.gen(function* () {
  const { client, queries } = yield* Memory.make
  let now = 0
  const clock = Effect.sync(() => now)

  const storage = Engine.make({
    client,
    queries: {
      ...queries,
      now: clock,
      meter: Effect.fnUntraced(function* (initial) {
        const meter = yield* queries.meter(initial)

        if (initial.algorithm === "fixed-window") {
          now += 200
        }

        return meter
      })
    }
  })

  return {
    layer: Layer.succeed(Jobs.Store, storage),
    advance: (at: number) => {
      now = at
    }
  }
})

it("samples time after all meter locks and skips elapsed deadlines without charging limits", () =>
  Effect.runPromise(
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
            Layer.provide(layer)
          )
        )
      )
    }).pipe(Effect.provide(TestClock.layer()))
  ))

it.each(["Expired", "Paused", "Cancelled", "Lost"])("checks for %s after decoding", (outcome) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { layer, advance } = yield* fixture
      const decoding = yield* Deferred.make<void>()
      const resume = yield* Deferred.make<void>()
      const invoke = vi.fn(() => Effect.void)

      const input = Schema.String.pipe(
        Schema.decodeTo(Schema.String, {
          decode: SchemaGetter.transformEffect(
            Effect.fnUntraced(function* (value: string) {
              if (Option.isSome(yield* Effect.serviceOption(Job.Current))) {
                yield* Deferred.succeed(decoding, undefined)
                yield* Deferred.await(resume)
              }

              return value
            })
          ),
          encode: SchemaGetter.passthrough()
        })
      )

      const Work = Job.make("SlowDecode", { input })

      yield* Effect.gen(function* () {
        const handle = yield* Work.submit("input", outcome === "Expired" ? { deadline: 500 } : {})
        const drain = yield* Effect.forkChild(Jobs.drain({ limit: 1 }))
        yield* Deferred.await(decoding)

        if (outcome === "Paused") {
          yield* handle.pause
        }

        if (outcome === "Cancelled") {
          yield* handle.cancel
        }

        if (outcome === "Expired" || outcome === "Lost") {
          advance(outcome === "Expired" ? 500 : 60_000)
        }

        yield* Deferred.succeed(resume, undefined)
        expect(yield* Fiber.join(drain)).toMatchObject({ started: 1, settled: outcome === "Lost" ? 0 : 1 })
        expect((yield* handle.status)._tag).toBe(outcome === "Lost" ? "Running" : outcome)
        expect(invoke).not.toHaveBeenCalled()
      }).pipe(
        Effect.provide(
          Layer.merge(Jobs.client(Work), Jobs.worker(Work.handle(invoke))).pipe(Layer.provide(layer))
        )
      )
    }).pipe(Effect.provide(TestClock.layer()))
  )
)
