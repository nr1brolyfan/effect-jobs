import { expect, it } from "@effect/vitest"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Layer from "effect/Layer"
import * as Match from "effect/Match"
import * as MutableRef from "effect/MutableRef"
import * as Schema from "effect/Schema"
import * as SchemaGetter from "effect/SchemaGetter"
import * as TestClock from "effect/testing/TestClock"
import { Job, Jobs } from "../../src/index.js"
import * as TestJobs from "../../src/TestJobs.js"

const fixture = (wait: Effect.Effect<void>, ready = Effect.void) => {
  const input = Schema.String.pipe(
    Schema.decodeTo(Schema.String, {
      decode: SchemaGetter.transformEffect((value) =>
        Effect.as(
          Match.value(value).pipe(
            Match.when("slow", () => wait),
            Match.orElse(() => ready)
          ),
          value
        )
      ),
      encode: SchemaGetter.passthrough()
    })
  )

  const task = Job.make("Decode", { input })

  const services = Layer.merge(
    Jobs.client(task),
    Jobs.worker(
      task.handle(() => Effect.void),
      { capacity: 1, pollInterval: 100, shutdown: 0 }
    )
  ).pipe(Layer.provide(TestJobs.layer))

  return { task, services }
}

it.effect("keeps starting ready work across short drains while a future decoder is blocked", () => {
  const active = MutableRef.make(0)
  const opened = MutableRef.make(0)

  const wait = Effect.acquireUseRelease(
    Effect.sync(() => {
      MutableRef.increment(opened)
      MutableRef.increment(active)
    }),
    () => Effect.never,
    () =>
      Effect.sync(() => {
        MutableRef.decrement(active)
      })
  )

  const { task, services } = fixture(wait)

  return Effect.gen(function* () {
    const future = yield* task.submit("slow", { delay: 1000 })

    yield* Effect.forEach(
      [1, 2],
      Effect.fnUntraced(function* (expectedOpened) {
        const ready = yield* task.submit("ready")
        const drain = yield* Effect.forkChild(Jobs.drain({ budget: 60 }))
        yield* TestClock.adjust(1)
        expect((yield* ready.status)._tag).toBe("Succeeded")
        yield* TestClock.adjust(59)
        expect(yield* Fiber.join(drain)).toMatchObject({ started: 1, settled: 1 })
        expect(MutableRef.get(opened)).toBe(expectedOpened)
        expect(MutableRef.get(active)).toBe(0)
        expect(yield* future.status).toMatchObject({ _tag: "Scheduled", failure: null, attempt: 0 })
      }),
      { discard: true }
    )
  }).pipe(Effect.provide(services))
})

it.effect(
  "reaches an independent asynchronous decoder beyond two full pages of blocked future inputs",
  () => {
    const { task, services } = fixture(Effect.never, Effect.sleep(2))

    return Effect.gen(function* () {
      const blocked = yield* Effect.forEach(Array.from({ length: 64 }), () =>
        task.submit("slow", { delay: 1000 })
      )

      const ready = yield* task.submit("ready")
      const drain = yield* Effect.forkChild(Jobs.drain({ budget: 60 }))
      yield* TestClock.adjust(60)
      expect(yield* Fiber.join(drain)).toMatchObject({ started: 1, settled: 1 })
      expect((yield* ready.status)._tag).toBe("Succeeded")

      yield* Effect.forEach(
        blocked,
        Effect.fnUntraced(function* (handle) {
          expect(yield* handle.status).toMatchObject({ _tag: "Scheduled", failure: null, attempt: 0 })
        }),
        { discard: true }
      )
    }).pipe(Effect.provide(services))
  }
)

it.effect("bounds speculative waiting across all pages by one poll interval", () => {
  const { task, services } = fixture(Effect.never)

  return Effect.gen(function* () {
    yield* Effect.forEach(Array.from({ length: 65 }), () => task.submit("slow", { delay: 1000 }))
    const drain = yield* Effect.forkChild(Jobs.drain())
    yield* TestClock.adjust(100)
    expect(drain.pollUnsafe()).toMatchObject({ _tag: "Success", value: { started: 0, settled: 0 } })
  }).pipe(Effect.provide(services))
})

it.effect("resumes past a scan of suspended future decoders on the next drain", () => {
  const { task, services } = fixture(Effect.never)

  return Effect.gen(function* () {
    yield* Effect.forEach(Array.from({ length: 100 }), () => task.submit("slow", { delay: 1000 }))
    const ready = yield* task.submit("ready")
    const drain = yield* Effect.forkChild(Jobs.drain({ budget: 60 }))
    yield* TestClock.adjust(60)
    expect(yield* Fiber.join(drain)).toMatchObject({ started: 0, exhausted: true })
    expect(yield* Jobs.drain({ budget: 60 })).toMatchObject({ started: 1, settled: 1 })
    expect((yield* ready.status)._tag).toBe("Succeeded")
  }).pipe(Effect.provide(services))
})

it.effect("keeps processing new arrivals after a blocked decoder becomes due", () => {
  const { task, services } = fixture(Effect.never, Effect.sleep(2))

  return Effect.gen(function* () {
    const blocked = yield* task.submit("slow", { delay: 50 })
    const worker = yield* Effect.forkChild(Jobs.run)
    yield* TestClock.adjust(110)

    yield* Effect.forEach(
      [1, 2],
      Effect.fnUntraced(function* () {
        const ready = yield* task.submit("ready")
        yield* TestClock.adjust(120)
        expect((yield* ready.status)._tag).toBe("Succeeded")
      }),
      { discard: true }
    )

    yield* Fiber.interrupt(worker)
    expect(Exit.hasInterrupts(yield* Fiber.await(worker))).toBe(true)
    expect(yield* blocked.status).toMatchObject({ attempt: 0, failure: null })
  }).pipe(Effect.provide(services))
})

it.effect("isolates a stuck due decoder from the next ready input within a short drain", () => {
  const { task, services } = fixture(Effect.never, Effect.sleep(2))

  return Effect.gen(function* () {
    const blocked = yield* task.submit("slow")
    const ready = yield* task.submit("ready")
    const drain = yield* Effect.forkChild(Jobs.drain({ budget: 60 }))
    yield* TestClock.adjust(60)
    expect(yield* Fiber.join(drain)).toMatchObject({ started: 1, settled: 1 })
    expect(yield* blocked.status).toMatchObject({ _tag: "Queued", attempt: 0, failure: null })
    expect((yield* ready.status)._tag).toBe("Succeeded")
  }).pipe(Effect.provide(services))
})

it.effect("allows a slow due decoder to finish beyond a poll interval in an unbudgeted drain", () => {
  const { task, services } = fixture(Effect.sleep(500))

  return Effect.gen(function* () {
    const slow = yield* task.submit("slow")
    const drain = yield* Effect.forkChild(Jobs.drain())
    yield* TestClock.adjust(1000)
    expect(drain.pollUnsafe()).toMatchObject({ _tag: "Success", value: { started: 1, settled: 1 } })
    expect((yield* slow.status)._tag).toBe("Succeeded")
  }).pipe(Effect.provide(services))
})

it.effect("still claims a completed decoder after spending the full routing scan", () => {
  const { task, services } = fixture(Effect.sleep(100))

  return Effect.gen(function* () {
    yield* Effect.forEach(Array.from({ length: 100 }), () => task.submit("slow"), { discard: true })

    yield* Effect.forEach(
      [1, 2, 3, 4],
      Effect.fnUntraced(function* () {
        const drain = yield* Effect.forkChild(Jobs.drain({ budget: 2000 }))
        yield* TestClock.adjust(2000)
        expect(yield* Fiber.join(drain)).toMatchObject({ started: 1, settled: 1 })
      }),
      { discard: true }
    )
  }).pipe(Effect.provide(services))
})

it.effect("rotates saturated decoder slots and releases cancelled inputs on the next scan", () => {
  const active = MutableRef.make(0)

  const blocked = Effect.acquireUseRelease(
    Effect.sync(() => {
      MutableRef.increment(active)
    }),
    () => Effect.never,
    () =>
      Effect.sync(() => {
        MutableRef.decrement(active)
      })
  )

  const { task, services } = fixture(blocked, Effect.sleep(1))

  return Effect.gen(function* () {
    const first = yield* task.submit("slow")
    const second = yield* task.submit("slow")
    const ready = yield* task.submit("ready")
    const worker = yield* Effect.forkChild(Jobs.run)
    yield* TestClock.adjust(110)
    expect((yield* ready.status)._tag).toBe("Succeeded")
    yield* first.cancel
    yield* second.cancel
    const another = yield* task.submit("another")
    yield* TestClock.adjust(110)
    expect((yield* another.status)._tag).toBe("Succeeded")
    expect(MutableRef.get(active)).toBe(0)
    yield* Fiber.interrupt(worker)
    expect(Exit.hasInterrupts(yield* Fiber.await(worker))).toBe(true)
  }).pipe(Effect.provide(services))
})

it.effect("continues polling during slow future decoding and can still process the input when due", () => {
  const { task, services } = fixture(Effect.sleep(500))

  return Effect.gen(function* () {
    const future = yield* task.submit("slow", { delay: 1000 })
    const worker = yield* Effect.forkChild(Jobs.run)
    yield* TestClock.adjust(10)
    const ready = yield* task.submit("ready")
    yield* TestClock.adjust(350)
    expect((yield* ready.status)._tag).toBe("Succeeded")
    expect(yield* future.status).toMatchObject({ _tag: "Scheduled", failure: null, attempt: 0 })
    yield* TestClock.adjust(2000)
    expect(yield* future.status).toMatchObject({ _tag: "Succeeded", attempt: 1 })
    yield* Fiber.interrupt(worker)
    expect(Exit.hasInterrupts(yield* Fiber.await(worker))).toBe(true)
  }).pipe(Effect.provide(services))
})

const workerFor = (mode: string) =>
  Match.value(mode).pipe(
    Match.when("run", () => Jobs.run),
    Match.orElse(() => Jobs.drain({ budget: 1000 }))
  )

it.effect.each(["run", "drain"])("keeps a finite due decoder alive under contention in %s", (mode) => {
  const { task, services } = fixture(Effect.sleep(5000), Effect.sleep(210))

  return Effect.gen(function* () {
    yield* task.submit("slow", { delay: 60_000 })
    const ready = yield* task.submit("ready", { deadline: 3000 })
    yield* task.submit("slow")
    const work = workerFor(mode)
    const worker = yield* Effect.forkChild(work)
    yield* TestClock.adjust(1000)
    expect(yield* ready.status).toMatchObject({ _tag: "Succeeded", attempt: 1 })
    yield* Fiber.interrupt(worker)
  }).pipe(Effect.provide(services))
})

it.effect.each(["run", "drain"])("rotates all due slots fairly across repeated scans in %s", (mode) => {
  const { task, services } = fixture(Effect.never, Effect.sleep(310))

  return Effect.gen(function* () {
    yield* task.submit("slow")
    const ready = yield* task.submit("ready", { deadline: 3000 })
    yield* task.submit("slow")
    yield* task.submit("slow")
    const work = workerFor(mode)
    const worker = yield* Effect.forkChild(work)

    yield* TestClock.adjust(
      Match.value(mode).pipe(
        Match.when("run", () => 2999),
        Match.orElse(() => 1000)
      )
    )

    expect(yield* ready.status).toMatchObject({ _tag: "Succeeded", attempt: 1 })
    yield* Fiber.interrupt(worker)
  }).pipe(Effect.provide(services))
})

it.effect.each([0, 60_000])("waits for the next poll after a decoder interrupts (delay %i)", (delay) => {
  const attempts = MutableRef.make(0)

  const { task, services } = fixture(
    Effect.gen(function* () {
      MutableRef.increment(attempts)
      yield* Effect.sleep(1)

      return yield* Effect.interrupt
    })
  )

  return Effect.gen(function* () {
    const blocked = yield* task.submit("slow", { delay })
    const worker = yield* Effect.forkChild(Jobs.run)
    yield* TestClock.adjust(50)
    expect(MutableRef.get(attempts)).toBe(1)
    const ready = yield* task.submit("ready")
    yield* TestClock.adjust(60)
    expect((yield* ready.status)._tag).toBe("Succeeded")
    expect(yield* blocked.status).toMatchObject({ attempt: 0, failure: null })
    yield* Fiber.interrupt(worker)
    const drain = yield* Effect.forkChild(Jobs.drain({ budget: 50 }))
    yield* TestClock.adjust(2)
    expect(drain.pollUnsafe()).toMatchObject({ _tag: "Success", value: { started: 0 } })
  }).pipe(Effect.provide(services))
})

it.effect("leaves an interrupted decoder unrouted and keeps the worker running", () => {
  const { task, services } = fixture(Effect.andThen(Effect.sleep(1), Effect.interrupt), Effect.sleep(2))

  return Effect.gen(function* () {
    const blocked = yield* task.submit("slow", { delay: 1000 })
    const ready = yield* task.submit("ready")
    const worker = yield* Effect.forkChild(Jobs.run)
    yield* TestClock.adjust(50)
    expect(worker.pollUnsafe()).toBeUndefined()
    expect((yield* ready.status)._tag).toBe("Succeeded")
    expect(yield* blocked.status).toMatchObject({ _tag: "Scheduled", attempt: 0 })
    yield* Fiber.interrupt(worker)
  }).pipe(Effect.provide(services))
})

it.effect.each(["cause", "fiber"])("isolates self-interruption by %s while a sibling settles", (kind) =>
  Effect.gen(function* () {
    const entered = yield* Deferred.make<void>()
    const task = Job.make("Interrupt", { input: Schema.String })

    const handler = task.handle((input) =>
      Match.value(input).pipe(
        Match.when("interrupt", () =>
          Effect.gen(function* () {
            const { attempt } = yield* Job.Current

            return yield* Match.value(attempt).pipe(
              Match.when(1, () =>
                Effect.gen(function* () {
                  yield* Deferred.await(entered)

                  return yield* Match.value(kind).pipe(
                    Match.when("fiber", () => Effect.withFiber(Fiber.interrupt)),
                    Match.orElse(() => Effect.interrupt)
                  )
                })
              ),
              Match.orElse(() => Effect.void)
            )
          })
        ),
        Match.orElse(() => Effect.andThen(Deferred.succeed(entered, undefined), Effect.sleep(10)))
      )
    )

    const services = Layer.merge(
      Jobs.client(task),
      Jobs.worker(handler, { capacity: 2, lease: 100, heartbeat: 30 })
    ).pipe(Layer.provide(TestJobs.layer))

    yield* Effect.gen(function* () {
      const interrupted = yield* task.submit("interrupt")
      const sibling = yield* task.submit("sibling")
      const drain = yield* Effect.forkChild(Jobs.drain())
      yield* TestClock.adjust(10)
      expect(yield* Fiber.await(drain)).toMatchObject({ _tag: "Success", value: { started: 2, settled: 1 } })
      expect(yield* interrupted.status).toMatchObject({ _tag: "Running", attempt: 1, leaseUntil: 100 })
      expect((yield* sibling.status)._tag).toBe("Succeeded")
      yield* TestClock.adjust(90)
      expect(yield* Jobs.drain()).toMatchObject({ started: 1, settled: 1, recovered: 1 })
      expect(yield* interrupted.status).toMatchObject({ _tag: "Succeeded", attempt: 2 })
    }).pipe(Effect.provide(services))
  })
)
