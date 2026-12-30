import { expect, it } from "@effect/vitest"
import * as Array from "effect/Array"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Layer from "effect/Layer"
import * as Match from "effect/Match"
import * as MutableRef from "effect/MutableRef"
import * as Schema from "effect/Schema"
import * as TestClock from "effect/testing/TestClock"
import * as Workflow from "effect/workflow/Workflow"
import * as WorkflowEngine from "effect/workflow/WorkflowEngine"
import { Job, Jobs, Policy, Trigger } from "../../src/index.ts"
import * as TestJobs from "../../src/TestJobs.ts"
import * as WorkflowJob from "../../src/WorkflowJob.ts"

const Batch = Job.make("Batch", { success: Schema.Array(Schema.Finite) })
const Part = Job.make("Part", { success: Schema.Finite })
const plan = () => Effect.succeed(Job.children(Part, { inputs: [undefined] }))

const layer = Jobs.client(Batch).pipe(Layer.provideMerge(TestJobs.layer))

it.effect("rejects an incompatible parent before fan-out and joins using the shared child codec", () =>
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
  }).pipe(Effect.provide(layer))
)

it.effect("does not leave a child blocked forever behind its waiting parent on a shared FIFO policy", () =>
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
  }).pipe(Effect.provide(layer))
)

it.effect("joins each queued occurrence before starting the next one on the same FIFO key", () =>
  Effect.gen(function* () {
    const policy = Policy.make("shared", { concurrency: 1, ordering: "fifo" })
    const order = MutableRef.make<ReadonlyArray<string>>([])
    const record = (name: string) => MutableRef.updateAndGet(order, Array.append(name)).length

    const parent = Batch.handle(
      () => {
        record("parent")

        return plan()
      },
      { policy }
    )

    const child = Part.handle(() => Effect.sync(() => record("child")), { policy })

    yield* Trigger.upsert({
      id: "batch",
      job: Batch,
      every: 10,
      startsAt: 0,
      limit: 3,
      missed: "catch-up",
      overlap: "queue"
    })

    yield* TestClock.adjust(20)
    const worker = Jobs.worker(parent, child)

    expect(yield* Jobs.drain().pipe(Effect.provide(worker))).toMatchObject({
      triggered: 3,
      started: 6,
      nextWakeUp: null
    })

    expect(MutableRef.get(order)).toEqual(["parent", "child", "parent", "child", "parent", "child"])
  }).pipe(Effect.provide(layer))
)

it.effect(
  "checks the deadline before joining a paused family whose last child finished during the pause",
  () =>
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
    }).pipe(Effect.provide(layer))
)

it.effect.each([99, 100])(
  "recovers a delivered result on activity replay at %i ms with a 100 ms deadline",
  (at) =>
    Effect.gen(function* () {
      const idempotencyKey = () => "one"

      const Process = Workflow.make("Process", {
        payload: {},
        idempotencyKey,
        success: Schema.Array(Schema.Finite),
        error: Schema.String
      })

      const register = Process.toLayer(() =>
        WorkflowJob.execute("batch", Batch, undefined, { deadline: 100 }).pipe(
          Effect.mapError((error) =>
            Match.value(error).pipe(
              Match.tag("SubmissionFailed", (failure) => failure.reason),
              Match.orElse((other) => other._tag)
            )
          )
        )
      )

      const committed = yield* Deferred.make<void>()
      const replay = yield* Deferred.make<void>()
      const client = yield* Jobs.Client
      const storage = client.storage

      // Lose the first activity result after commit, before it reaches the workflow journal.
      const transaction: (typeof client.storage)["transaction"] = (body) =>
        storage
          .transaction(body)
          .pipe(
            Effect.andThen(Deferred.succeed(committed, undefined)),
            Effect.andThen(Deferred.await(replay)),
            Effect.andThen(storage.transaction(body))
          )

      const retrying = {
        ...client,
        storage: {
          ...storage,
          transaction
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
    }).pipe(Effect.provide(layer))
)
