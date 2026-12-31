import { inspect } from "node:util"
import { assert, expect, it } from "@effect/vitest"
import * as Arr from "effect/Array"
import * as Cause from "effect/Cause"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Layer from "effect/Layer"
import * as Match from "effect/Match"
import * as Metric from "effect/Metric"
import * as MutableRef from "effect/MutableRef"
import * as Option from "effect/Option"
import * as Predicate from "effect/Predicate"
import * as Scheduler from "effect/Scheduler"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import * as Str from "effect/String"
import * as TestClock from "effect/testing/TestClock"
import * as Tracer from "effect/Tracer"
import * as Activity from "effect/workflow/Activity"
import * as DurableDeferred from "effect/workflow/DurableDeferred"
import * as Workflow from "effect/workflow/Workflow"
import * as WorkflowEngine from "effect/workflow/WorkflowEngine"
import { Job, Jobs } from "../../src/index.ts"
import * as TestJobs from "../../src/TestJobs.ts"
import * as WorkflowJob from "../../src/WorkflowJob.ts"

const Work = Job.make("Convert", {
  input: Schema.Int,
  success: Schema.FiniteFromString,
  error: Schema.Literal("Rejected")
})

const idempotencyKey = (payload: { readonly id: number }) => String(payload.id)

const Process = Workflow.make("Process", {
  payload: { id: Schema.Int },
  idempotencyKey,
  success: Schema.Finite,
  error: Schema.String
})

const worker = Work.handle(
  (id) =>
    Match.value(id).pipe(
      Match.when(
        (n) => n < 0,
        () => Effect.fail("Rejected" as const)
      ),
      Match.orElse((n) => Effect.succeed(n + 1))
    ),
  {
    retention: { success: 0, failure: 0 }
  }
)

const register = Process.toLayer((payload) =>
  WorkflowJob.execute("convert", Work, payload.id, { deadline: 1_000 }).pipe(
    Effect.mapError((error) =>
      Match.value(error).pipe(
        Match.when(Match.string, (message) => message),
        Match.tag("RunFailed", (failure) => failure.reason),
        Match.orElse((failure) => failure._tag)
      )
    )
  )
)

const layer = Layer.mergeAll(
  Jobs.client(Work, { mode: "joined" }),
  Jobs.worker(worker),
  Jobs.Admin.layer,
  WorkflowEngine.layerMemory
).pipe(Layer.provideMerge(TestJobs.layer))

const registered = register.pipe(Layer.provideMerge(layer))

const rows = Effect.flatMap(Jobs.Admin, (admin) => Stream.runCollect(admin.runs()))
const pending = Effect.flatMap(Jobs.Store, (storage) => storage.notifications(100))

it.effect("refuses a first submission after the workflow deadline without creating a run", () =>
  Effect.gen(function* () {
    yield* TestClock.adjust(1000)
    const start = Process.execute({ id: 11 }).pipe(Effect.provide(register))
    expect(yield* Effect.flip(start)).toBe("SubmissionFailed")
    expect(yield* rows).toEqual([])
    expect(yield* pending).toEqual([])
  }).pipe(Effect.provide(layer))
)

const cleanup = Effect.flatMap(Jobs.Admin, (admin) => admin.cleanup({ limit: 100 })).pipe(
  Effect.map((report) => report.removed)
)

const wait = Effect.fnUntraced(function* (id: string, state: "Complete" | "Suspended") {
  const result = yield* Effect.suspend(() => Process.poll(id)).pipe(
    Effect.repeat({
      until: (current) =>
        Match.value(
          Option.exists(
            current,
            (value) => Predicate.isTagged(value, state) || Predicate.isTagged(value, "Complete")
          )
        ).pipe(
          Match.when(true, () => Effect.succeed(true)),
          Match.orElse(() => Effect.as(Effect.yieldNow, false))
        )
    })
  )

  return yield* Option.match(
    Option.filter(result, (value) => Predicate.isTagged(value, state)),
    {
      onSome: (value) => Effect.succeed(value),
      onNone: () => Effect.die(new Error("Workflow completed before the expected suspension"))
    }
  )
})

const start = Effect.fnUntraced(function* (id: number) {
  const execution = yield* Process.execute({ id }, { discard: true })
  yield* wait(execution, "Suspended")

  return execution
})

it.effect(
  "keeps the deferred token and encoded receipt out of traces during suspension, delivery and replay",
  () => {
    const spans = MutableRef.make<ReadonlyArray<Tracer.NativeSpan>>([])

    const span: Tracer.Tracer["span"] = (options) => {
      const created = new Tracer.NativeSpan(options)
      MutableRef.update(spans, Arr.append(created))

      return created
    }

    const tracer = Tracer.make({
      span
    })

    const Private = Job.make("Private", { input: Schema.String, success: Schema.String })

    const step = Process.toLayer(() =>
      WorkflowJob.execute("private", Private, "PRIVATE_INPUT").pipe(Effect.as(1), Effect.orDie)
    ).pipe(Layer.provideMerge(Jobs.client(Private)))

    const consumer = Jobs.worker(Private.handle(() => Effect.succeed("PRIVATE_RESULT")))

    return Effect.gen(function* () {
      const id = yield* start(42)
      yield* Jobs.drain()
      const [notification] = yield* pending
      assert.ok(notification)
      expect((yield* WorkflowJob.dispatch()).delivered).toBe(1)
      yield* wait(id, "Complete")
      expect(yield* Process.execute({ id: 42 })).toBe(1)
      const names = Arr.map(MutableRef.get(spans), (span) => span.name)
      expect(names).toEqual(expect.arrayContaining(["WorkflowJob.execute", "WorkflowJob.dispatch"]))
      expect(Arr.some(names, Str.startsWith("WorkflowEngine.deferred"))).toBe(false)
      const metrics = yield* Metric.snapshot

      expect(
        Option.getOrUndefined(
          Arr.findFirst(metrics, (metric) => metric.id === "effect_jobs_workflow_delivered_total")
        )?.state
      ).toMatchObject({ count: 1 })

      const signals = inspect({ spans: MutableRef.get(spans), metrics }, { depth: null })
      expect(signals).not.toContain(notification.token)
      expect(signals).not.toContain("PRIVATE_")
    }).pipe(
      Effect.provide(Layer.merge(step, consumer)),
      Effect.provideService(Metric.MetricRegistry, new Map()),
      Effect.withTracer(tracer),
      Effect.provide(layer)
    )
  }
)

it.effect(
  "journals a typed result before wait and pins zero-retention work until the activity is durable",
  () =>
    Effect.gen(function* () {
      const client = yield* Jobs.Client
      const committed = yield* Deferred.make<void>()
      const resume = yield* Deferred.make<void>()
      const original = client.storage

      const transaction: (typeof client.storage)["transaction"] = (body) =>
        original
          .transaction(body)
          .pipe(Effect.tap(Deferred.succeed(committed, undefined)), Effect.tap(Deferred.await(resume)))

      const held = {
        ...client,
        storage: {
          ...original,
          transaction
        }
      } satisfies Jobs.Client["Service"]

      yield* Effect.gen(function* () {
        const execution = yield* Process.execute({ id: 8 }, { discard: true })
        yield* Deferred.await(committed)
        expect((yield* Jobs.drain()).started).toBe(1)
        expect(yield* pending).toHaveLength(1)
        expect(yield* cleanup).toBe(0)
        const [row] = yield* rows
        assert.ok(row)
        expect((yield* WorkflowJob.dispatch()).delivered).toBe(1)
        expect(yield* pending).toEqual([])
        expect(yield* cleanup).toBe(0)
        expect(yield* WorkflowJob.redeliver(row.id)).toBe(true)
        yield* Deferred.succeed(resume, undefined)
        yield* wait(execution, "Complete")
        expect(yield* cleanup).toBe(1)
        expect(yield* Process.execute({ id: 8 })).toBe(9)
        expect(yield* WorkflowJob.redeliver(row.id)).toBe(false)
      }).pipe(Effect.provide(register), Effect.provideService(Jobs.Client, held))
    }).pipe(Effect.provide(layer))
)

it.effect("resumes through two durable steps and replays after the first result is purged", () =>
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
  }).pipe(Effect.provide(layer))
)

it.effect.each(["retained", "purged"])("replays the same %s rejection under Activity.retry", (state) =>
  Effect.gen(function* () {
    const attempts = MutableRef.make<ReadonlyArray<number>>([])

    const step = Process.toLayer((payload) =>
      WorkflowJob.execute("convert", Work, payload.id).pipe(
        Effect.tapError(() =>
          Effect.gen(function* () {
            const attempt = yield* Activity.CurrentAttempt
            MutableRef.update(attempts, Arr.append(attempt))

            yield* Effect.when(
              Effect.map(cleanup, (removed) => expect(removed).toBe(1)),
              Effect.succeed(state === "purged" && attempt === 1)
            )
          })
        ),
        Activity.retry({ times: 1 }),
        Effect.mapError((error) =>
          Match.value(error).pipe(
            Match.when(Match.string, (message) => message),
            Match.orElse((failure) => failure._tag)
          )
        )
      )
    )

    yield* Effect.gen(function* () {
      const execution = yield* start(-3)
      expect((yield* Jobs.drain()).started).toBe(1)
      yield* WorkflowJob.dispatch()
      yield* wait(execution, "Complete")
      expect(MutableRef.get(attempts)).toEqual([1, 2])
      expect(yield* Effect.flip(Process.execute({ id: -3 }))).toBe("Rejected")
      expect((yield* Jobs.drain()).started).toBe(0)

      expect(yield* cleanup).toBe(
        Match.value(state).pipe(
          Match.when("purged", () => 0),
          Match.orElse(() => 1)
        )
      )

      expect(yield* rows).toEqual([])
    }).pipe(Effect.provide(step))
  }).pipe(Effect.provide(layer))
)

it.effect.each([
  { state: "Queued", ops: 2048 },
  { state: "Queued", ops: 5 },
  { state: "Running", ops: 2048 },
  { state: "Running", ops: 5 }
])("cancels a $state sibling when a parallel step fails on replay (yield after $ops ops)", ({ state, ops }) =>
  Effect.gen(function* () {
    const entered = yield* Deferred.make<void>()
    const finish = yield* Deferred.make<number>()
    const consuming = yield* Deferred.make<void>()
    const proceed = yield* Deferred.make<void>()
    const client = yield* Jobs.Client

    // Let the sibling reach its durable wait while the rejection is still being consumed.
    const release: (typeof client.storage)["release"] = (address, token, receipt) => {
      const release = client.storage.release(address, token, receipt)

      return Match.value(Boolean(receipt) && state === "Running").pipe(
        Match.when(true, () =>
          Deferred.succeed(consuming, undefined).pipe(
            Effect.andThen(Deferred.await(proceed)),
            Effect.andThen(release)
          )
        ),
        Match.orElse(() => release)
      )
    }

    const delayed = {
      ...client,
      storage: {
        ...client.storage,
        release
      }
    } satisfies Jobs.Client["Service"]

    const sibling = Work.handle(
      () => Effect.andThen(Deferred.succeed(entered, undefined), Deferred.await(finish)),
      { retention: { success: 0, failure: 0 } }
    )

    const steps = Process.toLayer((payload) => {
      const failure = WorkflowJob.execute("first", Work, -1, { priority: 1 })
      const pending = WorkflowJob.execute("second", Work, payload.id)

      const branches = Match.value(state).pipe(
        Match.when("Queued", () => [failure, pending] as const),
        Match.orElse(() => [pending, failure] as const)
      )

      return Effect.all(branches, { concurrency: "unbounded" }).pipe(
        Effect.provideService(Scheduler.MaxOpsBeforeYield, ops),
        Effect.map(([first, second]) => first + second),
        Effect.mapError((error) =>
          Match.value(error).pipe(
            Match.when(Match.string, (message) => message),
            Match.orElse((failure) => failure._tag)
          )
        )
      )
    })

    yield* Effect.gen(function* () {
      const execution = yield* start(12)
      expect(yield* rows).toHaveLength(2)
      expect((yield* Jobs.drain({ limit: 1 })).started).toBe(1)

      const drain = yield* Effect.when(
        Effect.forkChild(Jobs.drain().pipe(Effect.provide(Jobs.worker(sibling)))).pipe(
          Effect.tap(Deferred.await(entered))
        ),
        Effect.succeed(state === "Running")
      )

      const status = Effect.map(
        rows,
        (runs) => Option.getOrUndefined(Arr.findFirst(runs, (run) => run.priority === 0))?._tag
      )

      expect(yield* status).toBe(state)
      expect((yield* WorkflowJob.dispatch()).delivered).toBe(1)

      yield* Option.match(drain, {
        onNone: () => Effect.void,
        onSome: () => Effect.andThen(Deferred.await(consuming), Deferred.succeed(proceed, undefined))
      })

      yield* wait(execution, "Complete")
      expect(yield* Effect.flip(Process.execute({ id: 12 }))).toBe("Rejected")

      yield* Option.match(drain, {
        onNone: () => Effect.void,
        onSome: (fiber) =>
          Effect.gen(function* () {
            expect(yield* status).toBe("CancelRequested")
            yield* Deferred.succeed(finish, 13)
            yield* Fiber.join(fiber)
          })
      })

      expect(yield* status).toBe("Cancelled")
      expect((yield* Jobs.drain()).started).toBe(0)
      expect(yield* pending).toEqual([])
      expect(yield* cleanup).toBe(2)
    }).pipe(Effect.provide(steps), Effect.provideService(Jobs.Client, delayed))
  }).pipe(Effect.provide(layer))
)

it.effect(
  "isolates failed sends, retries in pages and preserves typed domain errors on duplicate delivery",
  () =>
    Effect.gen(function* () {
      const one = yield* start(-1)
      const two = yield* start(2)
      yield* Jobs.drain()
      const engine = yield* WorkflowEngine.WorkflowEngine
      const deferredDone = () => Effect.die("unavailable")

      const unavailable = { ...engine, deferredDone }

      const page = yield* WorkflowJob.dispatch({ limit: 1 }).pipe(
        Effect.provideService(WorkflowEngine.WorkflowEngine, unavailable)
      )

      expect(page.failed).toBe(1)
      assert.ok(page.next !== null)
      expect(yield* pending).toHaveLength(2)
      expect((yield* WorkflowJob.dispatch({ limit: 1, after: page.next })).delivered).toBe(1)

      yield* Effect.all([WorkflowJob.dispatch(), WorkflowJob.dispatch()], {
        concurrency: "unbounded"
      })

      yield* wait(one, "Complete")
      yield* wait(two, "Complete")
      expect(yield* Effect.flip(Process.execute({ id: -1 }))).toBe("Rejected")
      expect(yield* Process.execute({ id: 2 })).toBe(3)
      expect(yield* pending).toEqual([])
      expect(yield* cleanup).toBe(2)
    }).pipe(Effect.provide(registered))
)

it.effect("propagates workflow interruption without cancelling a suspended step on ordinary replay", () =>
  Effect.gen(function* () {
    const execution = yield* start(4)
    expect((yield* rows)[0]?._tag).toBe("Queued")
    yield* Process.interrupt(execution)
    const result = yield* wait(execution, "Complete")
    expect(Predicate.isTagged(result, "Complete") && Exit.isFailure(result.exit)).toBe(true)
    expect((yield* rows)[0]?._tag).toBe("Cancelled")
    expect((yield* Jobs.drain()).started).toBe(0)
    expect(yield* pending).toEqual([])
  }).pipe(Effect.provide(registered))
)

it.effect("expires a parked step and compensates once after a failed workflow", () =>
  Effect.gen(function* () {
    const compensations = MutableRef.make<ReadonlyArray<number>>([])

    const timed = Process.toLayer((payload) =>
      Effect.gen(function* () {
        yield* Process.withCompensation(Effect.succeed(payload.id), (id) =>
          Effect.sync(() => {
            MutableRef.update(compensations, Arr.append(id))
          })
        )

        return yield* WorkflowJob.execute("convert", Work, payload.id, { deadline: 500 })
      }).pipe(
        Effect.mapError((error) =>
          Match.value(error).pipe(
            Match.when(Match.instanceOf(Jobs.RunFailed), (failure) => failure.reason),
            Match.orElse(() => "unexpected")
          )
        )
      )
    )

    yield* Effect.gen(function* () {
      const execution = yield* start(7)
      expect(MutableRef.get(compensations)).toEqual([])
      yield* TestClock.adjust(500)
      expect((yield* Jobs.drain()).recovered).toBe(1)
      yield* WorkflowJob.dispatch()
      yield* wait(execution, "Complete")
      expect(yield* Effect.flip(Process.execute({ id: 7 }))).toBe("Expired")
      expect(MutableRef.get(compensations)).toEqual([7])
    }).pipe(Effect.provide(timed))
  }).pipe(Effect.provide(layer))
)

const lost = new Jobs.StorageError({ operation: "transaction", outcome: "Unknown", reason: "Connection" })

const loseReply = (failure = () => Cause.fail(lost)) =>
  Effect.updateService(Jobs.Client, (client) => {
    const transaction: (typeof client.storage)["transaction"] = (body, prepared) =>
      client.storage.transaction(body, prepared).pipe(Effect.andThen(() => Effect.failCause(failure())))

    return { ...client, storage: { ...client.storage, transaction } }
  })

it.effect("reconciles an unacknowledged submission without running the activity twice", () =>
  Effect.gen(function* () {
    const submissions = MutableRef.make(0)

    const failure = () => {
      MutableRef.increment(submissions)

      return Cause.fail(lost)
    }

    yield* Effect.gen(function* () {
      const execution = yield* start(9)
      yield* Jobs.drain()
      yield* WorkflowJob.dispatch()
      yield* wait(execution, "Complete")
      expect(yield* Process.execute({ id: 9 })).toBe(10)
      expect(MutableRef.get(submissions)).toBe(1)
      expect(yield* rows).toHaveLength(1)
    }).pipe(Effect.provide(register), loseReply(failure))
  }).pipe(Effect.provide(layer))
)

it.effect("cancels the confirmed job when interrupted during registration verification", () =>
  Effect.gen(function* () {
    const client = yield* Jobs.Client
    const entered = yield* Deferred.make<void>()
    const proceed = yield* Deferred.make<void>()

    const read: (typeof client.storage)["read"] = (address) =>
      Deferred.succeed(entered, undefined).pipe(
        Effect.andThen(Deferred.await(proceed)),
        Effect.andThen(client.storage.read(address))
      )

    yield* Effect.gen(function* () {
      const execution = yield* Process.execute({ id: 9 }, { discard: true })
      yield* Deferred.await(entered)
      expect((yield* rows)[0]?._tag).toBe("Queued")
      yield* Process.interrupt(execution)
      yield* Deferred.succeed(proceed, undefined)
      const result = yield* wait(execution, "Complete")
      assert.ok(Predicate.isTagged(result, "Complete"))
      expect(Exit.hasInterrupts(result.exit)).toBe(true)
      expect((yield* rows)[0]?._tag).toBe("Cancelled")
      expect((yield* Jobs.drain()).started).toBe(0)
    }).pipe(
      Effect.provide(register),
      loseReply(),
      Effect.provideService(Jobs.Client, { ...client, storage: { ...client.storage, read } })
    )
  }).pipe(Effect.provide(layer))
)

it.effect("lets Activity retry a mixed interruption and verify the same pinned run on a lost reply", () =>
  Effect.gen(function* () {
    const client = yield* Jobs.Client
    const attempts = MutableRef.make(0)
    const reads = MutableRef.make<ReadonlyArray<number>>([])

    const failure = () =>
      Match.value(MutableRef.getAndIncrement(attempts)).pipe(
        Match.when(0, () => Cause.combine(Cause.fail(lost), Cause.interrupt())),
        Match.orElse(() => Cause.fail(lost))
      )

    const read: (typeof client.storage)["read"] = (address) =>
      client.storage
        .read(address)
        .pipe(
          Effect.tap(() => Effect.sync(() => MutableRef.update(reads, Arr.append(MutableRef.get(attempts)))))
        )

    yield* Effect.gen(function* () {
      const execution = yield* Process.execute({ id: 9 }, { discard: true })

      // The activity runs in another fiber. Advance time only once its retry is scheduled.
      const clock = yield* TestClock.testClockWith(Effect.succeed)

      yield* Effect.repeat(Effect.yieldNow, {
        until: () => clock.stateUnsafe().sleeps.length > 0,
        times: 1000
      })

      const [retry] = clock.stateUnsafe().sleeps
      assert.ok(retry)

      yield* TestClock.setTime(retry[0])
      yield* wait(execution, "Suspended")
      expect(MutableRef.get(reads)).toEqual([2])
      expect(yield* rows).toHaveLength(1)
      yield* Jobs.drain()
      yield* WorkflowJob.dispatch()
      yield* wait(execution, "Complete")
      expect(yield* Process.execute({ id: 9 })).toBe(10)
    }).pipe(
      Effect.provide(register),
      loseReply(failure),
      Effect.provideService(Jobs.Client, { ...client, storage: { ...client.storage, read } })
    )
  }).pipe(Effect.provide(layer))
)

it.effect.each(["id", "token", "missing"] as const)("refuses invalid registration evidence: %s", (mismatch) =>
  Effect.gen(function* () {
    const client = yield* Jobs.Client

    const read: (typeof client.storage)["read"] = (address) =>
      Match.value(mismatch).pipe(
        Match.when("missing", () => Effect.fail(new Jobs.NotFound())),
        Match.when("id", () =>
          Effect.map(client.storage.read(address), (row) => ({
            ...row,
            id: "00000000-0000-4000-8000-000000000001"
          }))
        ),
        Match.orElse(() =>
          Effect.map(client.storage.read(address), (row) => ({
            ...row,
            details: { ...row.details, signal: "another-step" }
          }))
        )
      )

    const failure = yield* Process.execute({ id: 9 }).pipe(
      Effect.flip,
      Effect.provide(register),
      loseReply(),
      Effect.provideService(Jobs.Client, { ...client, storage: { ...client.storage, read } })
    )

    expect(failure).toBe("SubmissionFailed")
  }).pipe(Effect.provide(layer))
)

it.effect.each(["address", "result"])("retains evidence of a conflicting receipt: %s", (mismatch) =>
  Effect.gen(function* () {
    const execution = yield* start(20)
    yield* Jobs.drain()
    const [item] = yield* pending
    assert.ok(item)
    const parsed = DurableDeferred.TokenParsed.fromString(item.token)
    const other = DurableDeferred.make(parsed.deferredName, { success: Schema.Json })

    yield* DurableDeferred.succeed(other, {
      token: DurableDeferred.Token.make(item.token),
      value: {
        id: Match.value(mismatch).pipe(
          Match.when("address", () => "00000000-0000-4000-8000-000000000001"),
          Match.orElse(() => item.id)
        ),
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
  }).pipe(Effect.provide(registered))
)
