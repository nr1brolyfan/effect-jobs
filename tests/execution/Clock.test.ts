import { expect, it } from "@effect/vitest"
import * as Arr from "effect/Array"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Layer from "effect/Layer"
import * as Match from "effect/Match"
import * as Ref from "effect/Ref"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import * as String from "effect/String"
import * as TestClock from "effect/testing/TestClock"
import { Job, Jobs, Policy, Retry } from "../../src/index.js"
import * as TestJobs from "../../src/TestJobs.js"

const Work = Job.make("Work", {
  input: Schema.String,
  success: Schema.String,
  error: Schema.Literal("Fault")
})

const Echo = Work.handle(Effect.succeed)

const layer = Layer.merge(Jobs.client(Work), Jobs.Admin.layer).pipe(Layer.provideMerge(TestJobs.layer))

const drain = (handler: typeof Echo, options?: Jobs.WorkerOptions, input?: Jobs.DrainOptions) =>
  Jobs.drain(input).pipe(Effect.provide(Jobs.worker(handler, options ?? {})))

it.effect("does not charge an expired claim against the handler's retry budget", () =>
  Effect.gen(function* () {
    const gate = yield* Deferred.make<void>()

    const slow = Work.handle(() => Effect.andThen(Deferred.succeed(gate, undefined), Effect.never), {
      retry: Retry.fixed({ attempts: 2, delay: 100 })
    })

    const handle = yield* Work.submit("a")
    const work = yield* Effect.forkChild(drain(slow, { lease: 300 }))
    yield* Deferred.await(gate)
    yield* Fiber.interrupt(work)
    yield* TestClock.adjust(300)
    const failing = Work.handle(() => Effect.fail("Fault" as const))
    expect((yield* drain(failing)).recovered).toBe(1)
    expect(yield* handle.status).toMatchObject({ attempt: 2, _tag: "Retrying", availableAt: 400 })
    yield* TestClock.adjust(100)
    yield* drain(failing)
    expect(yield* handle.status).toMatchObject({ attempt: 3, _tag: "Failed" })
  }).pipe(Effect.provide(layer))
)

it.effect("does not replace a persisted custom policy with default behavior on restart", () =>
  Effect.gen(function* () {
    const handle = yield* Work.submit("a")

    const custom = Work.handle(() => Effect.fail("Fault" as const), {
      retry: Retry.make(() => Retry.after(100))
    })

    yield* drain(custom)
    yield* TestClock.adjust(100)
    expect(yield* Effect.flip(drain(Echo))).toMatchObject({ field: "worker.retryVersion" })
    expect((yield* handle.status).attempt).toBe(1)
    yield* drain(custom)
    expect((yield* handle.status).attempt).toBe(2)
  }).pipe(Effect.provide(layer))
)

it.effect("does not let a large FIFO backlog hide eligible work from bounded polling", () =>
  Effect.gen(function* () {
    const handler = Work.handle(Effect.succeed, {
      ordering: "fifo",
      concurrency: { limit: 1, key: (value) => String.slice(value, 0, 1) }
    })

    yield* Work.submit("a", { delay: "3 days" })

    yield* Jobs.transaction(
      Effect.forEach(
        Array.from({ length: 130 }, (_, i) => i),
        (id) => Work.submit(`a${id}`),
        { discard: true }
      )
    )

    const other = yield* Work.submit("b")
    const once = drain(handler, { capacity: 1 }, { limit: 1 })
    expect((yield* once).exhausted).toBe(true)
    expect((yield* once).started).toBe(1)
    expect(yield* other.await).toBe("b")
    expect((yield* once).nextWakeUp).toBe(3 * 86_400_000)
  }).pipe(Effect.provide(layer))
)

it.effect("reports an interrupted attempt at the invocation budget and keeps its recovery wake-up", () =>
  Effect.gen(function* () {
    const entered = yield* Deferred.make<void>()
    const slow = Work.handle(() => Effect.andThen(Deferred.succeed(entered, undefined), Effect.never))
    const handle = yield* Work.submit("a")
    const task = yield* Effect.forkChild(drain(slow, { lease: 1000 }, { budget: 50 }))
    yield* Deferred.await(entered)
    yield* TestClock.adjust(50)

    expect(yield* Fiber.join(task)).toMatchObject({
      started: 1,
      settled: 0,
      exhausted: true,
      nextWakeUp: 1000
    })

    expect((yield* handle.status)._tag).toBe("Running")
  }).pipe(Effect.provide(layer))
)

it.effect("stops polling on interruption and gives active work its shutdown period", () =>
  Effect.gen(function* () {
    const entered = yield* Deferred.make<void>()
    const finish = yield* Deferred.make<string>()

    const slow = Work.handle(() =>
      Effect.andThen(Deferred.succeed(entered, undefined), Deferred.await(finish))
    )

    const handle = yield* Work.submit("a")
    const worker = yield* Effect.forkChild(Effect.provide(Jobs.run, Jobs.worker(slow, { capacity: 1 })))
    yield* Deferred.await(entered)
    const second = yield* Work.submit("b")
    const stopping = yield* Effect.forkChild(Fiber.interrupt(worker))
    yield* TestClock.adjust(100)
    yield* Deferred.succeed(finish, "done")
    yield* Fiber.join(stopping)
    expect((yield* handle.status)._tag).toBe("Succeeded")
    expect((yield* second.status)._tag).toBe("Queued")
  }).pipe(Effect.provide(layer))
)

it.effect("preserves retry decisions and their original attempt budget across reinstalls", () =>
  Effect.gen(function* () {
    const flaky = Work.handle(() => Effect.fail("Fault" as const), {
      retry: Retry.exponential({ attempts: 3, delay: "1 second" })
    })

    const handle = yield* Work.submit("a")
    yield* drain(flaky)
    expect(yield* handle.status).toMatchObject({ _tag: "Retrying", attempt: 1, availableAt: 1000 })
    yield* TestClock.adjust(999)
    expect((yield* drain(flaky)).started).toBe(0)
    yield* TestClock.adjust(1)
    const changed = Work.handle(() => Effect.fail("Fault" as const), { retry: Retry.none })
    yield* drain(changed)
    expect(yield* handle.status).toMatchObject({ _tag: "Retrying", attempt: 2, availableAt: 3000 })
    yield* TestClock.adjust(2000)
    yield* drain(changed)
    expect(yield* Effect.flip(handle.await)).toBe("Fault")
    const manual = yield* handle.retry()
    expect(yield* manual.status).toMatchObject({ previousId: handle.id, attempt: 0 })
    yield* drain(Echo)
    expect(yield* manual.await).toBe("a")
    expect((yield* handle.status)._tag).toBe("Failed")
  }).pipe(Effect.provide(layer))
)

it.effect(
  "classifies defects, transient failures, service errors and explicit retry decisions separately",
  () =>
    Effect.gen(function* () {
      const handler = Work.handle(
        (input) =>
          Match.value(input).pipe(
            Match.when("private", () => Effect.die(new Error("provider secret"))),
            Match.when("busy", () => Effect.fail(new Job.Transient({ retryAfter: "1 minute" }))),
            Match.orElse(() => Effect.fail("Fault" as const))
          ),
        {
          retry: Retry.make((context) =>
            Match.value(context.attempt).pipe(
              Match.when(1, () => Retry.after("2 seconds")),
              Match.orElse(() => Retry.stop)
            )
          )
        }
      )

      const defect = yield* Work.submit("private")
      const busy = yield* Work.submit("busy")
      const domain = yield* Work.submit("fail")
      yield* drain(handler)

      expect(yield* Effect.flip(defect.await)).toMatchObject({
        _tag: "RunFailed",
        reason: "Defected"
      })

      const events = yield* Stream.runCollect(defect.events)
      const serialized = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(events)
      expect(serialized).not.toMatch(/provider secret|private/)
      expect((yield* busy.status).availableAt).toBe(60_000)
      expect((yield* domain.status).availableAt).toBe(2_000)
      yield* TestClock.adjust(2_000)
      expect((yield* drain(handler)).started).toBe(1)
      expect(yield* Effect.flip(domain.await)).toBe("Fault")
    }).pipe(Effect.provide(layer))
)

it.effect("enforces pause, resume, rescheduling, idempotent cancel and exclusive deadline", () =>
  Effect.gen(function* () {
    const a = yield* Work.submit("A", { delay: "3 days" })
    expect((yield* a.pause)._tag).toBe("Paused")
    yield* a.reschedule({ delay: 0 })
    expect((yield* drain(Echo)).started).toBe(0)
    expect((yield* a.resume)._tag).toBe("Queued")
    const b = yield* Work.submit("B", { deadline: 100 })
    expect((yield* Effect.flip(b.reschedule({ at: 100 })))._tag).toBe("Invalid")
    yield* b.pause
    const c = yield* Work.submit("C")
    expect(yield* c.cancel).toEqual(yield* c.cancel)
    expect((yield* Effect.flip(c.resume))._tag).toBe("Conflict")
    yield* TestClock.adjust(100)
    expect((yield* drain(Echo)).started).toBe(1)
    expect(yield* a.await).toBe("A")
    expect(yield* Effect.flip(b.await)).toMatchObject({ reason: "Expired" })
    expect(yield* Effect.flip(c.await)).toMatchObject({ reason: "Cancelled" })
  }).pipe(Effect.provide(layer))
)

it.effect("renews leases, interrupts active cancellation, and keeps progress without payloads", () =>
  Effect.gen(function* () {
    const gate = yield* Deferred.make<void>()
    const stopped = yield* Deferred.make<void>()

    const slow = Work.handle(
      Effect.fn(function* () {
        const current = yield* Job.Current
        yield* current.progress({ completed: 1, total: 3 })
        yield* Deferred.succeed(gate, undefined)

        return yield* Effect.never.pipe(Effect.ensuring(Deferred.succeed(stopped, undefined)))
      })
    )

    const handle = yield* Work.submit("slow")
    const task = yield* Effect.forkChild(drain(slow, { lease: 300, heartbeat: 100 }))
    yield* Deferred.await(gate)
    yield* TestClock.adjust(900)
    expect((yield* drain(Echo)).recovered).toBe(0)
    expect(yield* handle.progress).toEqual({ completed: 1, total: 3 })
    expect((yield* handle.cancel)._tag).toBe("CancelRequested")
    yield* TestClock.adjust(100)
    yield* Fiber.join(task)
    expect(yield* Deferred.isDone(stopped)).toBe(true)
    expect((yield* handle.status)._tag).toBe("Cancelled")

    expect(Arr.map(yield* Stream.runCollect(handle.events), (event) => event.action)).toEqual([
      "Submitted",
      "Claimed",
      "Progress",
      "Cancelled",
      "Settled"
    ])
  }).pipe(Effect.provide(layer))
)

it.effect(
  "times out a live attempt and recovers an interrupted drain without releasing a foreign lease",
  () =>
    Effect.gen(function* () {
      const running = yield* Deferred.make<void>()

      const timed = Work.handle(() => Effect.andThen(Deferred.succeed(running, undefined), Effect.never), {
        timeout: 500
      })

      const handle = yield* Work.submit("timeout")
      const task = yield* Effect.forkChild(drain(timed))
      yield* Deferred.await(running)
      yield* TestClock.adjust(500)
      yield* Fiber.join(task)
      expect(yield* Effect.flip(handle.await)).toMatchObject({ reason: "Timeout" })

      const once = yield* Deferred.make<void>()

      const crash = Work.handle(() => Effect.andThen(Deferred.succeed(once, undefined), Effect.never), {
        retry: Retry.none,
        concurrency: 1
      })

      const orphan = yield* Work.submit("orphan")
      const worker = yield* Effect.forkChild(drain(crash, { lease: 300 }))
      yield* Deferred.await(once)
      yield* Fiber.interrupt(worker)
      yield* TestClock.adjust(299)
      expect((yield* drain(Echo)).started).toBe(0)
      yield* TestClock.adjust(1)
      expect(yield* drain(Echo)).toMatchObject({ recovered: 1, settled: 1 })
      expect(yield* orphan.status).toMatchObject({ _tag: "Succeeded", attempt: 2, recoveries: 1 })
    }).pipe(Effect.provide(layer))
)

it.effect(
  "separates the priority queue from per-key FIFO, including a delayed head and independent keys",
  () =>
    Effect.gen(function* () {
      const order = yield* Ref.make<ReadonlyArray<string>>([])

      const handler = Work.handle((value) => Effect.as(Ref.update(order, Arr.append(value)), value), {
        concurrency: { limit: 1, key: (value) => String.slice(value, 0, 1) },
        ordering: "fifo",
        queue: "mail"
      })

      yield* Work.submit("a1", { delay: 1_000 })
      yield* Work.submit("a2", { priority: 10 })
      yield* Work.submit("b1")
      yield* Work.submit("c1", { priority: 1 })
      const admin = yield* Jobs.Admin
      yield* admin.pause("mail", { key: "hold", actor: "on-call", reason: "maintenance" })
      expect((yield* drain(handler)).started).toBe(0)
      yield* admin.resume("mail", { key: "release", actor: "on-call", reason: "restored" })
      yield* drain(handler, { capacity: 1 }, { limit: 4 })
      expect(yield* Ref.get(order)).toEqual(["c1", "b1"])
      yield* TestClock.adjust(1000)
      yield* drain(handler, { capacity: 1 }, { limit: 4 })
      expect(yield* Ref.get(order)).toEqual(["c1", "b1", "a1", "a2"])
    }).pipe(Effect.provide(layer))
)

it.effect("persists fixed windows and token buckets across worker restarts", () =>
  Effect.gen(function* () {
    const limiting = Policy.make("provider", { rateLimit: { limit: 2, per: "1 second" } })
    const window = Work.handle(Effect.succeed, { policy: limiting })
    yield* Effect.forEach(["a", "b", "c"], (value) => Work.submit(value))
    expect((yield* drain(window)).started).toBe(2)
    yield* TestClock.adjust(999)
    expect((yield* drain(window)).started).toBe(0)
    yield* TestClock.adjust(1)
    expect((yield* drain(window)).started).toBe(1)

    const bucket = Work.handle(Effect.succeed, {
      rateLimit: { algorithm: "token-bucket", limit: 2, per: "1 second", burst: 1 }
    })

    yield* Effect.forEach(["d", "e"], (value) => Work.submit(value))
    expect((yield* drain(bucket)).started).toBe(1)
    yield* TestClock.adjust(499)
    expect((yield* drain(bucket)).started).toBe(0)
    yield* TestClock.adjust(1)
    expect((yield* drain(bucket)).started).toBe(1)
  }).pipe(Effect.provide(layer))
)

it.effect("protects the deduplication window until bounded explicit cleanup", () =>
  Effect.gen(function* () {
    const first = yield* Work.submit("a", { key: "key" })
    yield* Work.submit("b")
    yield* drain(Echo)
    const admin = yield* Jobs.Admin
    expect((yield* admin.cleanup({ limit: 1 })).removed).toBe(0)
    yield* TestClock.adjust("24 hours")
    expect((yield* Work.submit("a", { key: "key" })).id).toBe(first.id)
    expect((yield* admin.cleanup({ limit: 1 })).removed).toBe(1)
    expect((yield* Effect.flip(first.status))._tag).toBe("NotFound")
    expect(yield* first.exists).toBe(false)
    expect((yield* Work.submit("a", { key: "key" })).id).not.toBe(first.id)
    expect((yield* admin.cleanup({ limit: 1 })).removed).toBe(1)
  }).pipe(Effect.provide(layer))
)
