import { Deferred, Effect, Fiber, Layer, Schema } from "effect"
import { TestClock } from "effect/testing"
import { Workflow, WorkflowEngine } from "effect/workflow"
import { expect, it } from "vitest"
import { Job, Jobs, Policy } from "../../src/index.js"
import * as TestJobs from "../../src/TestJobs.js"
import * as WorkflowJob from "../../src/WorkflowJob.js"

const Batch = Job.make("Batch", { success: Schema.Array(Schema.Finite) })
const Part = Job.make("Part", { success: Schema.Finite })
const plan = () => Effect.succeed(Job.children(Part, { inputs: [undefined] }))

const layer = Jobs.client(Batch).pipe(
  Layer.provideMerge(TestJobs.layer),
  Layer.provideMerge(TestClock.layer())
)

const run = <E>(effect: Effect.Effect<void, E, Jobs.Client | Jobs.Store>) =>
  Effect.runPromise(Effect.provide(effect, layer))

it("rejects an incompatible parent before fan-out and joins using the shared child codec", () =>
  run(
    Effect.gen(function* () {
      const Numeric = Job.make("Numeric", { success: Schema.FiniteFromString })
      const results = () => Effect.succeed(Job.children(Numeric, { inputs: [undefined] }))
      // @ts-expect-error a numeric parent cannot join string-encoded results
      const parent = Batch.handle(results)
      const child = Numeric.handle(() => Effect.succeed(42))
      const batch = yield* Batch.submit()
      expect((yield* Jobs.drain().pipe(Effect.provide(Jobs.worker(parent, child)))).started).toBe(1)
      expect(yield* Effect.flip(batch.await)).toMatchObject({ reason: "InvalidData" })
      const NumericBatch = Job.make("NumericBatch", { success: Schema.Array(Numeric.success) })
      const Collect = Job.make("Collect", { success: Schema.Array(Job.childResult(Numeric)) })

      const collect = Collect.handle(() =>
        Effect.succeed(Job.children(Numeric, { inputs: [undefined], failure: "collect" }))
      )

      yield* Effect.gen(function* () {
        const valid = yield* NumericBatch.submit()
        const tagged = yield* Collect.submit()
        yield* Jobs.drain().pipe(Effect.provide(Jobs.worker(NumericBatch.handle(results), collect, child)))
        expect(yield* valid.await).toEqual([42])
        expect(yield* tagged.await).toEqual([{ _tag: "Succeeded", value: 42 }])
      }).pipe(Effect.provide(Jobs.client(Jobs.make("Group").pipe(Jobs.add(NumericBatch), Jobs.add(Collect)))))
    })
  ))

it("does not leave a child blocked forever behind its waiting parent on a shared FIFO policy", () =>
  run(
    Effect.gen(function* () {
      const policy = Policy.make("shared", { concurrency: 1, ordering: "fifo" })
      const parent = Batch.handle(plan, { policy })
      const child = Part.handle(() => Effect.succeed(1), { policy })
      const batch = yield* Batch.submit()
      const drain = Jobs.drain().pipe(Effect.provide(Jobs.worker(parent, child)))
      yield* drain
      const report = yield* drain

      expect({ state: (yield* batch.status)._tag, wake: report.nextWakeUp }).toEqual({
        state: "Succeeded",
        wake: null
      })
    })
  ))

it("checks the deadline before joining a paused family whose last child finished during the pause", () =>
  run(
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>()
      const finish = yield* Deferred.make<number>()

      const child = Part.handle(() =>
        Effect.andThen(Deferred.succeed(entered, undefined), Deferred.await(finish))
      )

      const batch = yield* Batch.submit(undefined, { deadline: 100 })
      const drain = Jobs.drain().pipe(Effect.provide(Jobs.worker(Batch.handle(plan), child)))
      const worker = yield* Effect.forkChild(drain)
      yield* Deferred.await(entered)
      yield* batch.pause
      yield* Deferred.succeed(finish, 1)
      yield* Fiber.join(worker)
      expect(yield* batch.status).toMatchObject({ _tag: "Paused", progress: { completed: 1 } })
      yield* TestClock.adjust(100)
      expect((yield* batch.resume)._tag).toBe("Expired")
    })
  ))

it.each([99, 100])("recovers a delivered result on activity replay at %i ms with a 100 ms deadline", (at) =>
  run(
    Effect.gen(function* () {
      const Process = Workflow.make("Process", {
        payload: {},
        idempotencyKey: () => "one",
        success: Schema.Array(Schema.Finite),
        error: Schema.String
      })

      const register = Process.toLayer(() =>
        WorkflowJob.execute("batch", Batch, undefined, { deadline: 100 }).pipe(
          Effect.mapError((error) => (error._tag === "SubmissionFailed" ? error.reason : error._tag))
        )
      )

      const committed = yield* Deferred.make<void>()
      const replay = yield* Deferred.make<void>()
      const client = yield* Jobs.Client
      const storage = client.storage

      // Lose the first activity result after commit, before it reaches the workflow journal.
      const retrying = {
        ...client,
        storage: {
          ...storage,
          transaction: (body) =>
            storage
              .transaction(body)
              .pipe(
                Effect.andThen(Deferred.succeed(committed, undefined)),
                Effect.andThen(Deferred.await(replay)),
                Effect.andThen(storage.transaction(body))
              )
        }
      } satisfies Jobs.Client["Service"]

      yield* Effect.gen(function* () {
        const workflow = yield* Effect.forkChild(Process.execute({}))
        yield* Deferred.await(committed)
        const handler = Batch.handle(() => Effect.succeed([42]), { retention: { success: 0 } })
        yield* Jobs.drain().pipe(Effect.provide(Jobs.worker(handler)))
        expect((yield* WorkflowJob.dispatch()).delivered).toBe(1)
        yield* TestClock.adjust(at)
        yield* Deferred.succeed(replay, undefined)
        expect(yield* Fiber.join(workflow)).toEqual([42])
        const admin = yield* Jobs.Admin
        expect((yield* admin.cleanup({ limit: 1 })).removed).toBe(1)
      }).pipe(
        Effect.provide(register),
        Effect.provideService(Jobs.Client, retrying),
        Effect.provide(Layer.merge(WorkflowEngine.layerMemory, Jobs.Admin.layer))
      )
    })
  )
)
