import { Effect, Fiber, Layer, Schema, Stream } from "effect"
import { TestClock } from "effect/testing"
import { expect, it } from "vitest"
import * as Model from "../../src/core/Model.js"
import { Job, Jobs, Policy, Retry } from "../../src/index.js"
import * as TestJobs from "../../src/TestJobs.js"

const Work = Job.make("Work", { input: Schema.String, success: Schema.String })
const Other = Job.make("Other")
const catalog = Jobs.make("Shared").pipe(Jobs.add(Work), Jobs.add(Other))

const layer = Jobs.client(catalog).pipe(
  Layer.provideMerge(TestJobs.layer),
  Layer.provideMerge(TestClock.layer())
)

const run = <A, E>(effect: Effect.Effect<A, E, Jobs.Client | Jobs.Store>) =>
  Effect.runPromise(Effect.provide(effect, layer))

const prepare = Effect.gen(function* () {
  const storage = yield* Jobs.Store
  const handle = yield* Work.submit("a")
  const [ticket] = yield* storage.pendingRoutes([Work], 1)

  const execution = yield* Policy.resolve("Work@1", {
    concurrency: 1,
    retry: Retry.none,
    recoveryAttempts: 1
  })

  yield* storage.route(ticket!, yield* execution.forInput("a"))

  const claim = Effect.fnUntraced(function* (worker: string) {
    const [ready] = yield* storage.candidates([Work], 1)

    if (!ready) {
      return yield* Effect.die("Missing candidate")
    }

    const claim = yield* storage.claim({ ticket: ready, worker, lease: 100 })

    if (!claim) {
      return yield* Effect.die("Missing claim")
    }

    return claim
  })

  return { storage, handle, claim }
})

it("fences stale owners at lease expiry and rejects a duplicate settlement after recovery", () =>
  run(
    Effect.gen(function* () {
      const { claim, storage, handle } = yield* prepare
      const stale = yield* claim("A")
      const success = Model.Settlement.Success({ result: '"done"' })
      yield* TestClock.adjust(100)
      expect((yield* Effect.flip(storage.renew(stale, 100)))._tag).toBe("LeaseLost")
      expect((yield* Effect.flip(storage.progress(stale, { completed: 0, total: 1 })))._tag).toBe("LeaseLost")
      expect((yield* Effect.flip(storage.settle(stale, success)))._tag).toBe("LeaseLost")
      expect(yield* storage.recover([Work], 1)).toBe(1)
      const current = yield* claim("A")
      expect(current.generation).toBe(stale.generation + 1)
      expect((yield* Effect.flip(storage.settle(stale, success)))._tag).toBe("LeaseLost")
      expect((yield* Effect.flip(storage.check({ ...current, worker: "B" })))._tag).toBe("LeaseLost")
      yield* storage.settle(current, success)
      expect((yield* Effect.flip(storage.settle(current, success)))._tag).toBe("LeaseLost")
      expect(yield* handle.await).toBe("done")

      expect((yield* Stream.runCollect(handle.events)).map((item) => item.action)).toEqual([
        "Submitted",
        "Claimed",
        "Recovered",
        "Claimed",
        "Settled"
      ])
    })
  ))

it("bounds recovery independently of handler retry and releases permits on exhaustion", () =>
  run(
    Effect.gen(function* () {
      const { claim, storage, handle } = yield* prepare

      for (const id of ["A", "B"]) {
        yield* claim(id)
        yield* TestClock.adjust(100)
        expect(yield* storage.recover([Work], 1)).toBe(1)
      }

      expect(yield* Effect.flip(handle.await)).toMatchObject({ reason: "Recovery" })
      const second = yield* prepare
      expect((yield* second.claim("C")).id).toBe(second.handle.id)
    })
  ))

it("permits one of many concurrent contenders and prevents duplicate invocations", () =>
  run(
    Effect.gen(function* () {
      const seen: Array<string> = []

      const handler = Work.handle((id) =>
        Effect.sync(() => {
          seen.push(id)

          return id
        })
      )

      const jobs = Array.from({ length: 60 }, (_, i) => `${i}`)
      yield* Effect.forEach(jobs, (id) => Work.submit(id), { concurrency: 5 })
      const compete = Jobs.drain({ limit: 30 }).pipe(Effect.provide(Jobs.worker(handler, { capacity: 5 })))
      yield* Effect.all([compete, compete, compete, compete], { concurrency: 4 })
      yield* compete
      expect(seen.sort()).toEqual(jobs.sort())
    })
  ))

it("shares permits across job types and releases on settlement", () =>
  run(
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
      expect(a?._tag).toBe("Running")

      const runOther = Jobs.drain().pipe(
        Effect.provide(Jobs.worker(Other.handle(() => Effect.void, { policy })))
      )

      expect((yield* runOther).started).toBe(0)
      yield* Work.run(a!.id).cancel
      yield* TestClock.adjust("20 seconds")
      yield* Fiber.join(fiber)
      expect((yield* runOther).started).toBe(1)
      expect((yield* other.status)._tag).toBe("Succeeded")
    })
  ))
