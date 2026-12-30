import { expect, it, vi } from "@effect/vitest"
import { Deferred, Effect, Fiber, Layer, Match, Option, Ref, Schema, SchemaGetter } from "effect"
import { Job, Jobs } from "../../src/index.js"
import * as Engine from "../../src/storage/Engine.js"
import * as Memory from "../../src/storage/Memory.js"

// Advance storage time independently of the worker's heartbeat timer.
const fixture = Effect.gen(function* () {
  const { client, queries } = yield* Memory.make
  const now = yield* Ref.make(0)

  const storage = Engine.make({
    client,
    queries: {
      ...queries,
      now: Ref.get(now),
      meter: Effect.fnUntraced(function* (initial) {
        const meter = yield* queries.meter(initial)

        yield* Ref.update(now, (time) => time + 200).pipe(
          Effect.when(Effect.succeed(initial.algorithm === "fixed-window"))
        )

        return meter
      })
    }
  })

  return {
    layer: Layer.succeed(Jobs.Store, storage),
    advance: (at: number) => Ref.set(now, at)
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
          Layer.provide(layer)
        )
      )
    )
  })
)

it.effect.each([
  ["Expired", { deadline: 500 }, 1, "Expired"],
  ["Paused", {}, 1, "Paused"],
  ["Cancelled", {}, 1, "Cancelled"],
  ["Lost", {}, 0, "Running"]
] as const)("checks for %s after decoding", ([outcome, options, settled, status]) =>
  Effect.gen(function* () {
    const { layer, advance } = yield* fixture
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
        Match.when("Lost", () => advance(60_000)),
        Match.exhaustive
      )

      yield* Deferred.succeed(resume, undefined)
      expect(yield* Fiber.join(drain)).toMatchObject({ started: 1, settled })
      expect((yield* handle.status)._tag).toBe(status)
      expect(invoke).not.toHaveBeenCalled()
    }).pipe(
      Effect.provide(
        Layer.merge(Jobs.client(Work), Jobs.worker(Work.handle(invoke))).pipe(Layer.provide(layer))
      )
    )
  })
)
