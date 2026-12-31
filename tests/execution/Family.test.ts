import { assert, expect, it } from "@effect/vitest"
import * as Arr from "effect/Array"
import * as Boolean from "effect/Boolean"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Layer from "effect/Layer"
import * as Match from "effect/Match"
import * as Predicate from "effect/Predicate"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import * as TestClock from "effect/testing/TestClock"
import { Job, Jobs, Policy } from "../../src/index.ts"
import * as TestJobs from "../../src/TestJobs.ts"

const Part = Job.make("Part", {
  input: Schema.Int,
  success: Schema.String,
  error: Schema.Literal("Broken")
})

const Batch = Job.make("Batch", {
  input: Schema.Array(Schema.Int),
  success: Schema.Array(Schema.String)
})

const shared = Policy.make("processing", { concurrency: 1 })

const batch = Batch.handle((inputs) => Effect.succeed(Job.children(Part, { inputs, concurrency: 1 })), {
  policy: shared
})

const part = Part.handle((input) => Effect.succeed(`part:${input}`), { policy: shared })
const catalog = Jobs.make("Imports").pipe(Jobs.add(Batch), Jobs.add(Part))

const layer = Layer.merge(Jobs.client(catalog), Jobs.Admin.layer).pipe(Layer.provideMerge(TestJobs.layer))

const drain = (implementation: typeof part, limit = 10) =>
  Jobs.drain({ limit }).pipe(Effect.provide(Jobs.worker(implementation)))

const plan = Jobs.drain().pipe(Effect.provide(Jobs.worker(batch)))

it.effect("recovers an expired waiting parent and its abandoned child in batches of one", () =>
  Effect.gen(function* () {
    const entered = yield* Deferred.make<void>()
    const handle = yield* Batch.submit([1, 2], { deadline: 100 })
    yield* plan
    const slow = Part.handle(() => Effect.andThen(Deferred.succeed(entered, undefined), Effect.never))
    const work = yield* Effect.forkChild(drain(slow, 1))
    yield* Deferred.await(entered)
    yield* Fiber.interrupt(work)
    yield* TestClock.adjust(100)
    const once = Jobs.drain({ limit: 1 }).pipe(Effect.provide(Jobs.worker(batch, part)))
    expect((yield* once).recovered).toBe(1)
    expect((yield* handle.status)._tag).toBe("CancelRequested")
    expect((yield* once).recovered).toBe(1)
    expect(yield* Effect.flip(handle.await)).toMatchObject({ reason: "Expired" })
    expect((yield* once).nextWakeUp).toBeNull()
  }).pipe(Effect.provide(layer))
)

it.effect("enforces the parent deadline when only a child worker is installed", () =>
  Effect.gen(function* () {
    const handle = yield* Batch.submit([1, 2], { deadline: 100 })
    yield* plan
    yield* TestClock.adjust(100)
    expect((yield* drain(part)).started).toBe(0)
    expect((yield* handle.status)._tag).toBe("Expired")
  }).pipe(Effect.provide(layer))
)

it.effect("releases a parent's shared permit and lease before processing a durable plan and joins once", () =>
  Effect.gen(function* () {
    const handle = yield* Batch.submit([3, 5, 1])
    expect((yield* plan).settled).toBe(1)

    expect(yield* handle.status).toMatchObject({
      _tag: "WaitingForChildren",
      progress: { completed: 0, failed: 0, total: 3 }
    })

    yield* TestClock.adjust("1 hour")
    expect((yield* plan).recovered).toBe(0)
    yield* drain(part, 1)
    expect(yield* handle.progress).toEqual({ completed: 1, failed: 0, total: 3 })
    yield* handle.pause
    expect((yield* drain(part)).started).toBe(0)
    yield* handle.resume
    yield* drain(part)
    expect(yield* handle.await).toEqual(["part:3", "part:5", "part:1"])

    expect(Arr.map(yield* Stream.runCollect(handle.children), (row) => row._tag)).toEqual([
      "Succeeded",
      "Succeeded",
      "Succeeded"
    ])

    const history = yield* Stream.runCollect(handle.events)
    expect(Arr.filter(history, (event) => event.action === "Joined")).toHaveLength(1)
    expect((yield* drain(part)).started).toBe(0)
  }).pipe(Effect.provide(layer))
)

it.effect("retains input order after out-of-order settlement and handles empty plans", () =>
  Effect.gen(function* () {
    const parallel = Batch.handle((inputs) => Effect.succeed(Job.children(Part, { inputs })))
    const handle = yield* Batch.submit([1, 2, 3])
    const empty = yield* Batch.submit([])
    yield* Jobs.drain().pipe(Effect.provide(Jobs.worker(parallel)))
    expect(yield* empty.await).toEqual([])
    const [first, second] = yield* Stream.runCollect(handle.children)
    assert.ok(first && second)
    yield* Part.run(first.id).pause
    yield* Part.run(second.id).pause
    yield* drain(part)
    yield* Part.run(second.id).resume
    yield* drain(part)
    yield* Part.run(first.id).resume
    yield* drain(part)
    expect(yield* handle.await).toEqual(["part:1", "part:2", "part:3"])
  }).pipe(Effect.provide(layer))
)

it.effect(
  "selectively replays failed children, preserving complete results and lineage beyond source retention",
  () =>
    Effect.gen(function* () {
      const handle = yield* Batch.submit([1, 2, 3])
      yield* plan

      const bad = Part.handle((n) =>
        Boolean.match(n === 2, {
          onTrue: () => Effect.fail("Broken" as const),
          onFalse: () => Effect.succeed(`original:${n}`)
        })
      )

      yield* drain(bad)
      expect(yield* Effect.flip(handle.await)).toMatchObject({ reason: "Children" })
      const original = yield* Stream.runCollect(handle.children)
      const replacement = yield* handle.retry({ children: "failed" })
      expect(yield* replacement.progress).toEqual({ completed: 2, failed: 0, total: 3 })
      const successors = yield* Stream.runCollect(replacement.children)
      expect(Arr.map(successors, (child) => child.previousId)).toEqual(Arr.map(original, (child) => child.id))
      yield* TestClock.adjust("8 days")
      const admin = yield* Jobs.Admin
      expect((yield* admin.cleanup({ limit: 1 })).removed).toBe(1)
      expect((yield* Effect.flip(handle.status))._tag).toBe("NotFound")
      expect((yield* drain(part)).started).toBe(1)
      expect(yield* replacement.await).toEqual(["original:1", "part:2", "original:3"])
    }).pipe(Effect.provide(layer))
)

it.effect("preserves each child's retention window, including a copied result retained forever", () =>
  Effect.gen(function* () {
    const short = Batch.handle((inputs) => Effect.succeed(Job.children(Part, { inputs })), {
      retention: { success: 0, failure: 0 }
    })

    const limited = Part.handle((value) => Effect.succeed(String(value)), {
      retention: { success: "1 hour" }
    })

    const admin = yield* Jobs.Admin
    const cleanup = admin.cleanup({ limit: 20 })
    const run = yield* Batch.submit([1])
    yield* Jobs.drain().pipe(Effect.provide(Jobs.worker(short, limited)))
    expect(yield* cleanup).toEqual({ removed: 0, retained: 1, next: null })
    expect(yield* run.await).toEqual(["1"])
    yield* TestClock.adjust("1 hour")
    expect(yield* cleanup).toEqual({ removed: 1, retained: 0, next: null })

    const mixed = Part.handle(
      (value) =>
        Boolean.match(value === 1, {
          onTrue: () => Effect.fail("Broken" as const),
          onFalse: () => Effect.succeed(String(value))
        }),
      {
        retention: { success: "forever", failure: 0 }
      }
    )

    const failed = yield* Batch.submit([1, 2])
    yield* Jobs.drain().pipe(Effect.provide(Jobs.worker(short, mixed)))
    const successor = yield* failed.retry({ children: "failed" })
    yield* drain(limited)
    yield* TestClock.adjust("365 days")
    expect(yield* cleanup).toEqual({ removed: 0, retained: 2, next: null })
    expect(yield* successor.await).toEqual(["1", "2"])
    expect((yield* Stream.runCollect(successor.children))[1]?.cleanupAt).toBeNull()
  }).pipe(Effect.provide(layer))
)

it.effect("cascades cancellation, keeping the parent nonterminal until the active child acknowledges", () =>
  Effect.gen(function* () {
    const running = yield* Deferred.make<void>()
    const handle = yield* Batch.submit([1, 2, 3])
    yield* plan
    const slow = Part.handle(() => Effect.andThen(Deferred.succeed(running, undefined), Effect.never))
    const worker = yield* Effect.forkChild(drain(slow, 1))
    yield* Deferred.await(running)
    expect((yield* handle.cancel)._tag).toBe("CancelRequested")
    expect((yield* handle.status).progress).toMatchObject({ failed: 2 })
    yield* TestClock.adjust("20 seconds")
    yield* Fiber.join(worker)
    expect((yield* handle.status)._tag).toBe("Cancelled")
    expect(Arr.every(yield* Stream.runCollect(handle.children), Predicate.isTagged("Cancelled"))).toBe(true)
  }).pipe(Effect.provide(layer))
)

it.effect("covers fail-fast, domain-error collection and an unavailable result", () =>
  Effect.gen(function* () {
    const Item = Schema.TaggedUnion({
      Succeeded: { value: Schema.String },
      Failed: { error: Schema.Literal("Broken") },
      Unavailable: { state: Schema.Literals(["Failed", "Defected", "Cancelled", "Expired"]) }
    })

    const Collect = Job.make("Collect", { success: Schema.Array(Item) })

    const collect = Collect.handle(() =>
      Effect.succeed(Job.children(Part, { inputs: [1, 2, 3], failure: "collect" }))
    )

    const fast = Batch.handle((inputs) =>
      Effect.succeed(Job.children(Part, { inputs, failure: "fail-fast" }))
    )

    const mixed = Part.handle((input) =>
      Match.value(input).pipe(
        Match.when(1, () => Effect.fail("Broken" as const)),
        Match.when(2, () => Effect.die("private")),
        Match.orElse(() => Effect.succeed("ok"))
      )
    )

    const failed = yield* Batch.submit([1, 2, 3])
    const captured = yield* Effect.provide(Collect.submit(), Jobs.client(Collect))
    yield* Jobs.drain().pipe(Effect.provide(Jobs.worker(collect, fast)))
    yield* Jobs.drain({ limit: 6 }).pipe(Effect.provide(Jobs.worker(mixed, { capacity: 1 })))

    expect(Arr.map(yield* Stream.runCollect(failed.children), (item) => item._tag)).toEqual([
      "Failed",
      "Cancelled",
      "Cancelled"
    ])

    expect(yield* Effect.provide(captured.await, Jobs.client(Collect))).toEqual([
      { _tag: "Failed", error: "Broken" },
      { _tag: "Unavailable", state: "Defected" },
      { _tag: "Succeeded", value: "ok" }
    ])
  }).pipe(Effect.provide(layer))
)
