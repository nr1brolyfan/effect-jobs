import { assert, expect, it } from "@effect/vitest"
import * as Arr from "effect/Array"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Layer from "effect/Layer"
import * as Order from "effect/Order"
import * as Ref from "effect/Ref"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import * as TestClock from "effect/testing/TestClock"
import * as Model from "../../src/core/Model.ts"
import { Job, Jobs, Policy, Retry } from "../../src/index.ts"
import * as TestJobs from "../../src/TestJobs.ts"

const Work = Job.make("Work", { input: Schema.String, success: Schema.String })
const Other = Job.make("Other")
const catalog = Jobs.make("Shared").pipe(Jobs.add(Work), Jobs.add(Other))

const layer = Jobs.client(catalog).pipe(Layer.provideMerge(TestJobs.layer))

const prepare = Effect.gen(function* () {
  const storage = yield* Jobs.Store
  const handle = yield* Work.submit("a")
  const [ticket] = yield* storage.pendingRoutes([Work], 1)

  const execution = yield* Policy.resolve("Work@1", {
    concurrency: 1,
    retry: Retry.none,
    recoveryAttempts: 1
  })

  assert.ok(ticket)
  yield* storage.route(ticket, yield* execution.forInput("a"))

  const claim = Effect.fnUntraced(function* (worker: string) {
    const [ready] = yield* storage.candidates([Work], 1)

    assert.ok(ready, "Missing candidate")

    const claim = yield* storage.claim({ ticket: ready, worker, lease: 100 })

    assert.ok(claim, "Missing claim")

    return claim
  })

  return { storage, handle, claim }
})

it.effect("fences the previous generation once recovery commits, even for the same worker", () =>
  Effect.gen(function* () {
    const { claim, storage, handle } = yield* prepare
    const stale = yield* claim("A")
    const success = Model.Settlement.Success({ result: '"done"' })
    yield* TestClock.adjust(100)
    expect(yield* storage.check(stale)).toBe("Running")
    expect((yield* Effect.flip(storage.check(stale, "preparing")))._tag).toBe("LeaseLost")
    expect((yield* Effect.flip(storage.renew(stale, 100, "preparing")))._tag).toBe("LeaseLost")
    expect(yield* storage.recover([Work], 1)).toBe(1)
    expect((yield* Effect.flip(storage.renew(stale, 100)))._tag).toBe("LeaseLost")
    expect((yield* Effect.flip(storage.progress(stale, { completed: 0, total: 1 })))._tag).toBe("LeaseLost")
    expect((yield* Effect.flip(storage.settle(stale, success)))._tag).toBe("LeaseLost")
    const current = yield* claim("A")
    expect(current.generation).toBe(stale.generation + 1)
    expect((yield* Effect.flip(storage.settle(stale, success)))._tag).toBe("LeaseLost")
    expect((yield* Effect.flip(storage.check({ ...current, worker: "B" })))._tag).toBe("LeaseLost")
    yield* storage.settle(current, success)
    expect((yield* Effect.flip(storage.settle(current, success)))._tag).toBe("LeaseLost")
    expect(yield* handle.await).toBe("done")

    expect(Arr.map(yield* Stream.runCollect(handle.events), (item) => item.action)).toEqual([
      "Submitted",
      "Claimed",
      "Recovered",
      "Claimed",
      "Settled"
    ])
  }).pipe(Effect.provide(layer))
)

it.effect("bounds recovery independently of handler retry and releases permits on exhaustion", () =>
  Effect.gen(function* () {
    const { claim, storage, handle } = yield* prepare

    yield* Effect.forEach(
      ["A", "B"],
      Effect.fnUntraced(function* (id: string) {
        yield* claim(id)
        yield* TestClock.adjust(100)
        expect(yield* storage.recover([Work], 1)).toBe(1)
      }),
      { discard: true }
    )

    expect(yield* Effect.flip(handle.await)).toMatchObject({ reason: "Recovery" })
    const second = yield* prepare
    expect((yield* second.claim("C")).id).toBe(second.handle.id)
  }).pipe(Effect.provide(layer))
)

it.effect("permits one of many concurrent contenders and prevents duplicate invocations", () =>
  Effect.gen(function* () {
    const seen = yield* Ref.make<ReadonlyArray<string>>([])
    const handler = Work.handle((id) => Ref.update(seen, Arr.append(id)).pipe(Effect.as(id)))

    const jobs = Array.from({ length: 60 }, (_, i) => `${i}`)
    yield* Effect.forEach(jobs, (id) => Work.submit(id), { concurrency: 5 })
    const compete = Jobs.drain({ limit: 30 }).pipe(Effect.provide(Jobs.worker(handler, { capacity: 5 })))
    yield* Effect.all([compete, compete, compete, compete], { concurrency: 4 })
    yield* compete
    expect(Arr.sort(yield* Ref.get(seen), Order.String)).toEqual(Arr.sort(jobs, Order.String))
  }).pipe(Effect.provide(layer))
)

it.effect("shares permits across job types and releases on settlement", () =>
  Effect.gen(function* () {
    const policy = Policy.make("provider", { concurrency: 1 })
    yield* Work.submit("a")
    const other = yield* Other.submit()

    const live = Jobs.worker(
      Work.handle(() => Effect.never, { policy }),
      Other.handle(() => Effect.void, { policy })
    )

    const storage = yield* Jobs.Store
    const fiber = yield* Effect.forkChild(Effect.provide(Jobs.drain({ limit: 1 }), live))
    yield* TestClock.adjust(100)
    const [a] = yield* storage.list({ job: Work }, 0).pipe(Effect.map((page) => page.items))
    assert.ok(a)
    expect(a._tag).toBe("Running")

    const runOther = Jobs.drain().pipe(
      Effect.provide(Jobs.worker(Other.handle(() => Effect.void, { policy })))
    )

    expect((yield* runOther).started).toBe(0)
    yield* Work.run(a.id).cancel
    yield* TestClock.adjust("20 seconds")
    yield* Fiber.join(fiber)
    expect((yield* runOther).started).toBe(1)
    expect((yield* other.status)._tag).toBe("Succeeded")
  }).pipe(Effect.provide(layer))
)
