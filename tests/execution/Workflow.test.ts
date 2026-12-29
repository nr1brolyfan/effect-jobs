import { inspect } from "node:util"
import { Deferred, Effect, Exit, Layer, Metric, Option, Schema, Stream, Tracer } from "effect"
import { TestClock } from "effect/testing"
import { DurableDeferred, Workflow, WorkflowEngine } from "effect/workflow"
import { expect, it } from "vitest"
import { Job, Jobs } from "../../src/index.js"
import * as TestJobs from "../../src/TestJobs.js"
import * as WorkflowJob from "../../src/WorkflowJob.js"

const Work = Job.make("Convert", {
  input: Schema.Int,
  success: Schema.FiniteFromString,
  error: Schema.Literal("Rejected")
})

const Process = Workflow.make("Process", {
  payload: { id: Schema.Int },
  idempotencyKey: (payload) => String(payload.id),
  success: Schema.Finite,
  error: Schema.String
})

const worker = Work.handle((id) => (id < 0 ? Effect.fail("Rejected" as const) : Effect.succeed(id + 1)), {
  retention: { success: 0, failure: 0 }
})

const register = Process.toLayer((payload) =>
  WorkflowJob.execute("convert", Work, payload.id, { deadline: 1_000 }).pipe(
    Effect.mapError((error) =>
      typeof error === "string" ? error : error._tag === "RunFailed" ? error.reason : error._tag
    )
  )
)

const layer = Layer.mergeAll(
  Jobs.client(Work, { mode: "joined" }),
  Jobs.worker(worker),
  Jobs.Admin.layer,
  WorkflowEngine.layerMemory
).pipe(Layer.provideMerge(TestJobs.layer), Layer.provideMerge(TestClock.layer()))

type Services = Jobs.Client | Jobs.Admin | Jobs.Worker | Jobs.Store | WorkflowEngine.WorkflowEngine

const run = <E>(effect: Effect.Effect<void, E, Services>) => Effect.runPromise(Effect.provide(effect, layer))

const rows = Effect.flatMap(Jobs.Admin, (admin) => Stream.runCollect(admin.runs()))
const pending = Effect.flatMap(Jobs.Store, (storage) => storage.notifications(100))

it("refuses a first submission after the workflow deadline without creating a run", () =>
  run(
    Effect.gen(function* () {
      yield* TestClock.adjust(1000)
      const start = Process.execute({ id: 11 }).pipe(Effect.provide(register))
      expect(yield* Effect.flip(start)).toBe("SubmissionFailed")
      expect(yield* rows).toEqual([])
      expect(yield* pending).toEqual([])
    })
  ))

const cleanup = Effect.flatMap(Jobs.Admin, (admin) => admin.cleanup({ limit: 100 })).pipe(
  Effect.map((report) => report.removed)
)

const wait = Effect.fnUntraced(function* (id: string, state: "Complete" | "Suspended") {
  while (true) {
    const result = yield* Process.poll(id)

    if (Option.isSome(result) && result.value._tag === state) {
      return result.value
    }

    if (Option.isSome(result) && result.value._tag === "Complete") {
      return yield* Effect.die(new Error("Workflow completed before the expected suspension"))
    }

    yield* Effect.yieldNow
  }
})

const start = Effect.fnUntraced(function* (id: number) {
  const execution = yield* Process.execute({ id }, { discard: true })
  yield* wait(execution, "Suspended")

  return execution
})

it("keeps the deferred token and encoded receipt out of traces during suspension, delivery and replay", () => {
  const spans: Array<Tracer.NativeSpan> = []

  const tracer = Tracer.make({
    span(options) {
      const span = new Tracer.NativeSpan(options)
      spans.push(span)

      return span
    }
  })

  const Private = Job.make("Private", { input: Schema.String, success: Schema.String })

  const step = Process.toLayer(() =>
    WorkflowJob.execute("private", Private, "PRIVATE_INPUT").pipe(Effect.as(1), Effect.orDie)
  ).pipe(Layer.provideMerge(Jobs.client(Private)))

  const consumer = Jobs.worker(Private.handle(() => Effect.succeed("PRIVATE_RESULT")))

  return run(
    Effect.gen(function* () {
      const id = yield* start(42)
      yield* Jobs.drain()
      const [notification] = yield* pending
      expect(notification).toBeDefined()
      expect((yield* WorkflowJob.dispatch()).delivered).toBe(1)
      yield* wait(id, "Complete")
      expect(yield* Process.execute({ id: 42 })).toBe(1)
      const names = spans.map((span) => span.name)
      expect(names).toEqual(expect.arrayContaining(["WorkflowJob.execute", "WorkflowJob.dispatch"]))
      expect(names.some((name) => name.startsWith("WorkflowEngine.deferred"))).toBe(false)
      const metrics = yield* Metric.snapshot

      expect(
        metrics.find((metric) => metric.id === "effect_jobs_workflow_delivered_total")?.state
      ).toMatchObject({ count: 1 })

      const signals = inspect({ spans, metrics }, { depth: null })
      expect(signals).not.toContain(notification!.token)
      expect(signals).not.toContain("PRIVATE_")
    }).pipe(
      Effect.provide(Layer.merge(step, consumer)),
      Effect.provideService(Metric.MetricRegistry, new Map()),
      Effect.withTracer(tracer)
    )
  )
})

it("journals a typed result before wait and pins zero-retention work until the activity is durable", () =>
  run(
    Effect.gen(function* () {
      const client = yield* Jobs.Client
      const committed = yield* Deferred.make<void>()
      const resume = yield* Deferred.make<void>()
      const original = client.storage

      const held = {
        ...client,
        storage: {
          ...original,
          transaction: (body) =>
            original
              .transaction(body)
              .pipe(Effect.tap(Deferred.succeed(committed, undefined)), Effect.tap(Deferred.await(resume)))
        }
      } satisfies Jobs.Client["Service"]

      yield* Effect.gen(function* () {
        const execution = yield* Process.execute({ id: 8 }, { discard: true })
        yield* Deferred.await(committed)
        expect((yield* Jobs.drain()).started).toBe(1)
        expect(yield* pending).toHaveLength(1)
        expect(yield* cleanup).toBe(0)
        const [row] = yield* rows
        expect((yield* WorkflowJob.dispatch()).delivered).toBe(1)
        expect(yield* pending).toEqual([])
        expect(yield* cleanup).toBe(0)
        expect(yield* WorkflowJob.redeliver(row!.id)).toBe(true)
        yield* Deferred.succeed(resume, undefined)
        yield* wait(execution, "Complete")
        expect(yield* cleanup).toBe(1)
        expect(yield* Process.execute({ id: 8 })).toBe(9)
        expect(yield* WorkflowJob.redeliver(row!.id)).toBe(false)
      }).pipe(Effect.provide(register), Effect.provideService(Jobs.Client, held))
    })
  ))

it("resumes through two durable steps and replays after the first result is purged", () =>
  run(
    Effect.gen(function* () {
      const steps = Process.toLayer((payload) =>
        Effect.gen(function* () {
          const first = yield* WorkflowJob.execute("first", Work, payload.id)

          return yield* WorkflowJob.execute("second", Work, first)
        }).pipe(Effect.orDie)
      )

      yield* Effect.gen(function* () {
        const execution = yield* start(5)
        yield* Process.resume(execution)
        yield* wait(execution, "Suspended")
        expect(yield* rows).toHaveLength(1)
        yield* Jobs.drain()
        yield* WorkflowJob.dispatch()
        yield* wait(execution, "Suspended")
        expect(yield* rows).toHaveLength(2)
        expect(yield* cleanup).toBe(1)
        yield* Jobs.drain()
        yield* WorkflowJob.dispatch()
        yield* wait(execution, "Complete")
        expect(yield* Process.execute({ id: 5 })).toBe(7)
        expect(yield* cleanup).toBe(1)
        expect(yield* rows).toHaveLength(0)
      }).pipe(Effect.provide(steps))
    })
  ))

it("isolates failed sends, retries in pages and preserves typed domain errors on duplicate delivery", () =>
  run(
    Effect.gen(function* () {
      const one = yield* start(-1)
      const two = yield* start(2)
      yield* Jobs.drain()
      const engine = yield* WorkflowEngine.WorkflowEngine
      const unavailable = { ...engine, deferredDone: () => Effect.die("unavailable") }

      const page = yield* WorkflowJob.dispatch({ limit: 1 }).pipe(
        Effect.provideService(WorkflowEngine.WorkflowEngine, unavailable)
      )

      expect(page.failed).toBe(1)
      expect(page.next).not.toBeNull()
      expect(yield* pending).toHaveLength(2)
      expect((yield* WorkflowJob.dispatch({ limit: 1, after: page.next! })).delivered).toBe(1)
      yield* Effect.all([WorkflowJob.dispatch(), WorkflowJob.dispatch()], { concurrency: "unbounded" })
      yield* wait(one, "Complete")
      yield* wait(two, "Complete")
      expect(yield* Effect.flip(Process.execute({ id: -1 }))).toBe("Rejected")
      expect(yield* Process.execute({ id: 2 })).toBe(3)
      expect(yield* pending).toEqual([])
      expect(yield* cleanup).toBe(2)
    }).pipe(Effect.provide(register))
  ))

it("propagates workflow interruption without cancelling a suspended step on ordinary replay", () =>
  run(
    Effect.gen(function* () {
      const execution = yield* start(4)
      expect((yield* rows)[0]?._tag).toBe("Queued")
      yield* Process.interrupt(execution)
      const result = yield* wait(execution, "Complete")
      expect(result._tag === "Complete" && Exit.isFailure(result.exit)).toBe(true)
      expect((yield* rows)[0]?._tag).toBe("Cancelled")
      expect((yield* Jobs.drain()).started).toBe(0)
      expect(yield* pending).toEqual([])
    }).pipe(Effect.provide(register))
  ))

it("expires a parked step and compensates once after a failed workflow", () =>
  run(
    Effect.gen(function* () {
      const compensations: Array<number> = []

      const timed = Process.toLayer((payload) =>
        Effect.gen(function* () {
          yield* Process.withCompensation(Effect.succeed(payload.id), (id) =>
            Effect.sync(() => {
              compensations.push(id)
            })
          )

          return yield* WorkflowJob.execute("convert", Work, payload.id, { deadline: 500 })
        }).pipe(Effect.mapError((error) => (error instanceof Jobs.RunFailed ? error.reason : "unexpected")))
      )

      yield* Effect.gen(function* () {
        const execution = yield* start(7)
        expect(compensations).toEqual([])
        yield* TestClock.adjust(500)
        expect((yield* Jobs.drain()).recovered).toBe(1)
        yield* WorkflowJob.dispatch()
        yield* wait(execution, "Complete")
        expect(yield* Effect.flip(Process.execute({ id: 7 }))).toBe("Expired")
        expect(compensations).toEqual([7])
      }).pipe(Effect.provide(timed))
    })
  ))

it("reconciles an unacknowledged submission without running the activity twice", () =>
  run(
    Effect.gen(function* () {
      const client = yield* Jobs.Client
      let submissions = 0

      const offline = {
        ...client,
        storage: {
          ...client.storage,
          transaction: (body) =>
            client.storage.transaction(body).pipe(
              Effect.andThen(() => {
                submissions++

                return Effect.fail(new Jobs.StorageError({ operation: "transaction", outcome: "Unknown" }))
              })
            )
        }
      } satisfies Jobs.Client["Service"]

      yield* Effect.gen(function* () {
        const execution = yield* start(9)
        yield* Jobs.drain()
        yield* WorkflowJob.dispatch()
        yield* wait(execution, "Complete")
        expect(yield* Process.execute({ id: 9 })).toBe(10)
        expect(submissions).toBe(1)
        expect(yield* rows).toHaveLength(1)
      }).pipe(Effect.provide(register), Effect.provideService(Jobs.Client, offline))
    })
  ))

it.each(["address", "result"])("retains evidence of a conflicting receipt: %s", (mismatch) =>
  run(
    Effect.gen(function* () {
      const execution = yield* start(20)
      yield* Jobs.drain()
      const [item] = yield* pending
      const parsed = DurableDeferred.TokenParsed.fromString(item!.token)
      const other = DurableDeferred.make(parsed.deferredName, { success: Schema.Json })

      yield* DurableDeferred.succeed(other, {
        token: DurableDeferred.Token.make(item!.token),
        value: {
          id: mismatch === "address" ? globalThis.crypto.randomUUID() : item!.id,
          name: Work.name,
          version: 1,
          state: "Succeeded",
          failure: null,
          result: '"100"'
        }
      })

      yield* wait(execution, "Complete")
      expect(yield* Effect.flip(Process.execute({ id: 20 }))).toBe("StorageError")
      expect(yield* cleanup).toBe(0)
      expect(yield* pending).toHaveLength(1)
    }).pipe(Effect.provide(register))
  )
)
