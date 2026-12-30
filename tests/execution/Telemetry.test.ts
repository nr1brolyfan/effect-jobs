import { inspect } from "node:util"
import { assert, expect, it } from "@effect/vitest"
import * as Array from "effect/Array"
import * as Boolean from "effect/Boolean"
import * as Cause from "effect/Cause"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Layer from "effect/Layer"
import * as Logger from "effect/Logger"
import * as Match from "effect/Match"
import * as Metric from "effect/Metric"
import * as MutableRef from "effect/MutableRef"
import * as Option from "effect/Option"
import * as References from "effect/References"
import * as Schema from "effect/Schema"
import * as SchemaGetter from "effect/SchemaGetter"
import * as Scope from "effect/Scope"
import * as Stream from "effect/Stream"
import * as String from "effect/String"
import * as TestClock from "effect/testing/TestClock"
import * as Tracer from "effect/Tracer"
import * as Telemetry from "../../src/core/Telemetry.ts"
import { Job, Jobs, Retry } from "../../src/index.ts"
import * as TestJobs from "../../src/TestJobs.ts"

const Work = Job.make("Work", {
  input: Schema.String,
  success: Schema.String,
  error: Schema.String
})

const Batch = Job.make("Batch", { success: Schema.Array(Schema.String) })
const all = Jobs.make("Queue").pipe(Jobs.add(Batch), Jobs.add(Work))

const layer = Layer.merge(Jobs.client(all), Jobs.Admin.layer).pipe(Layer.provideMerge(TestJobs.layer))

const capture = () => {
  const spans = MutableRef.make<ReadonlyArray<Tracer.NativeSpan>>([])
  const logs = MutableRef.make<ReadonlyArray<ReturnType<typeof Logger.formatStructured.log>>>([])

  const span: Tracer.Tracer["span"] = (options) => {
    const created = new Tracer.NativeSpan(options)
    MutableRef.update(spans, Array.append(created))

    return created
  }

  const tracer = Tracer.make({
    span
  })

  const logger = Logger.make(
    (options) => MutableRef.updateAndGet(logs, Array.append(Logger.formatStructured.log(options))).length
  )

  const run = <A, E>(work: Effect.Effect<A, E, Jobs.Client | Jobs.Admin | Jobs.Store>) =>
    work.pipe(
      Effect.provide(layer),
      Effect.withTracer(tracer),
      Effect.provide(Logger.layer([logger, Logger.tracerLogger])),
      Effect.provideService(References.MinimumLogLevel, "Debug"),
      Effect.provideService(Metric.MetricRegistry, new Map()),
      Effect.provideService(Metric.CurrentMetricAttributes, { tenant: "PRIVATE_TENANT" }),
      Effect.annotateSpans("request", "PRIVATE_REQUEST"),
      Effect.annotateLogs("user", "PRIVATE_USER"),
      Effect.withLogSpan("PRIVATE_SPAN")
    )

  const snapshot = () => ({ spans: MutableRef.get(spans), logs: MutableRef.get(logs) })

  return { run, snapshot }
}

it.effect("keeps callback logs and annotations off jobs spans while preserving application traces", () =>
  Effect.gen(function* () {
    const { run, snapshot } = capture()

    const callback = Effect.fnUntraced(function* (name: string) {
      yield* Effect.logInfo("PRIVATE_MESSAGE")
      yield* Effect.annotateCurrentSpan("secret", "PRIVATE_ATTRIBUTE")
      yield* Effect.logInfo("PRIVATE_CHILD_EVENT").pipe(Effect.withSpan(`application.${name}`))
    })

    const text = Schema.String.pipe(
      Schema.decodeTo(Schema.String, {
        encode: SchemaGetter.transformEffect((value) => Effect.as(callback("encode"), value)),
        decode: SchemaGetter.transformEffect((value) => Effect.as(callback("decode"), value))
      })
    )

    const job = Job.make("Transform", { input: text, success: text })
    const handler = job.handle((input) => Effect.as(callback("handler"), input))
    const batch = Job.make("TransformBatch", { success: Schema.Array(text) })
    const plan = Job.children(job, { inputs: [] })

    const parent = batch.handle(() =>
      Effect.succeed(
        new Job.Children<ReadonlyArray<string>, never, ReadonlyArray<string>>((schema) =>
          Effect.andThen(callback("prepare"), plan.prepare(schema))
        )
      )
    )

    yield* run(
      Effect.gen(function* () {
        const handle = yield* Jobs.transaction(Effect.andThen(callback("transaction"), job.submit("data")))
        yield* Jobs.drain().pipe(Effect.provide(Jobs.worker(handler)))
        expect(yield* handle.await.pipe(Effect.withSpan("application.await"))).toBe("data")
        yield* batch.submit()
        yield* Jobs.drain().pipe(Effect.provide(Jobs.worker(parent)))
      }).pipe(Effect.provide(Jobs.client(Jobs.make("Logging").pipe(Jobs.add(job), Jobs.add(batch)))))
    )

    const { spans, logs } = snapshot()
    const owned = Array.filter(spans, (span) => String.startsWith(span.name, "Jobs."))

    Array.forEach(owned, (span) => {
      expect(Array.map(span.events, ([name]) => name)).toEqual(["effect-jobs operation completed"])
      expect(inspect([span.events, span.attributes], { depth: null })).not.toContain("PRIVATE_")
      expect(span.status).toMatchObject({ _tag: "Ended", exit: Exit.void })
    })

    const children = Array.filter(
      spans,
      (span) => String.startsWith(span.name, "application.") && span.name !== "application.await"
    )

    const parents = Array.map(children, (child) => {
      const { parent } = child
      assert.ok(parent._tag === "Some")

      const owner = Option.getOrUndefined(
        Array.findFirst(spans, (span) => span.spanId === parent.value.spanId)
      )

      assert.ok(owner)

      expect(parent.value._tag).toBe(
        Boolean.match(String.startsWith(owner.name, "Jobs."), {
          onTrue: () => "ExternalSpan",
          onFalse: () => "Span"
        })
      )

      expect(child.traceId).toBe(owner.traceId)
      expect(child.attributes.get("request")).toBe("PRIVATE_REQUEST")
      expect(child.events[0]?.[2]).toMatchObject({ user: "PRIVATE_USER" })

      return [child.name, owner.name]
    })

    expect(parents).toEqual([
      ["application.transaction", "Jobs.transaction"],
      ["application.encode", "Jobs.submit"],
      ["application.decode", "Jobs.route"],
      ["application.decode", "Jobs.execute"],
      ["application.handler", "Jobs.execute"],
      ["application.encode", "Jobs.execute"],
      ["application.decode", "application.await"],
      ["application.prepare", "Jobs.execute"]
    ])

    expect(
      Option.getOrUndefined(
        Array.findFirst(spans, (span) => span.name === "application.await")
      )?.attributes.get("secret")
    ).toBe("PRIVATE_ATTRIBUTE")

    const messages = Array.filter(logs, (log) => log.message === "PRIVATE_MESSAGE")
    expect(messages).toHaveLength(children.length)

    Array.forEach(messages, (message) => {
      expect(message.annotations).toMatchObject({ user: "PRIVATE_USER" })
    })
  })
)

it.effect("isolates finalizers registered directly on decoder and handler scopes", () =>
  Effect.gen(function* () {
    const { run, snapshot } = capture()

    const cleanup = Effect.andThen(
      Effect.logInfo("PRIVATE_CLEANUP"),
      Effect.annotateCurrentSpan("secret", "PRIVATE_INPUT")
    )

    const register = Effect.flatMap(Effect.scope, (scope) => Scope.addFinalizer(scope, cleanup))

    const input = Schema.String.pipe(
      Schema.decodeTo(Schema.String, {
        decode: SchemaGetter.transformEffect((value) => Effect.as(register, value)),
        encode: SchemaGetter.passthrough()
      })
    )

    const task = Job.make("Scoped", { input })
    const handler = task.handle(() => register)

    yield* run(
      Effect.gen(function* () {
        yield* task.submit("PRIVATE_INPUT")
        expect((yield* Jobs.drain()).settled).toBe(1)
      }).pipe(Effect.provide(Layer.merge(Jobs.client(task), Jobs.worker(handler))))
    )

    const { spans, logs } = snapshot()
    expect(Array.filter(logs, (entry) => entry.message === "PRIVATE_CLEANUP")).toHaveLength(3)

    Array.forEach(spans, (span) => {
      expect(inspect([span.events, span.attributes], { depth: null })).not.toContain("PRIVATE_")
    })
  })
)

it.effect("uses the transaction as the external parent across a disabled driver span", () =>
  Effect.gen(function* () {
    const { run, snapshot } = capture()
    yield* TestClock.adjust(100)

    const parent = yield* run(
      Effect.currentParentSpan.pipe(
        Telemetry.invoke,
        Effect.withTracerEnabled(true),
        Effect.withSpan("driver"),
        Effect.withTracerEnabled(false),
        Telemetry.observe("Jobs.transaction"),
        Effect.provideService(References.TracerTimingEnabled, false)
      )
    )

    const { spans } = snapshot()
    expect(spans).toHaveLength(1)
    const [transaction] = spans
    assert.ok(transaction)

    expect(transaction.status).toMatchObject({
      _tag: "Ended",
      startTime: 0n,
      endTime: 0n,
      exit: Exit.void
    })

    expect(parent).toMatchObject({
      _tag: "ExternalSpan",
      traceId: transaction.traceId,
      spanId: transaction.spanId
    })
  })
)

it.effect(
  "correlates attempts and dependencies without exporting payloads, audit receipts or request labels",
  () =>
    Effect.gen(function* () {
      const { run, snapshot } = capture()
      const parent = Batch.handle(() => Effect.succeed(Job.children(Work, { inputs: ["PRIVATE_INPUT"] })))
      const releases = MutableRef.make(0)

      const handler = Work.handle(
        Effect.fnUntraced(function* (input) {
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              MutableRef.increment(releases)
            })
          )

          yield* Effect.annotateCurrentSpan("secret", input)
          const current = yield* Job.Current

          return yield* Match.value(current.attempt).pipe(
            Match.when(1, () => Effect.fail(new Job.Transient({ retryAfter: 500 }))),
            Match.when(2, () => Effect.fail("PRIVATE_ERROR")),
            Match.orElse(() => Effect.succeed("PRIVATE_SUCCESS"))
          )
        }),
        {
          retry: Retry.fixed({ attempts: 3, delay: 100 }),
          concurrency: { limit: 1, key: () => "PRIVATE_SLOT" }
        }
      )

      const { id, childId, metrics } = yield* run(
        Effect.gen(function* () {
          const admin = yield* Jobs.Admin

          const batch = yield* Jobs.transaction(
            Batch.submit(undefined, {
              key: "PRIVATE_KEY",
              metadata: { private: "PRIVATE_METADATA" }
            })
          )

          const execute = Jobs.drain().pipe(
            Effect.provide(Jobs.worker(parent, handler, { id: "PRIVATE_OWNER" }))
          )

          expect((yield* execute).started).toBe(2)
          expect(MutableRef.get(releases)).toBe(1)
          yield* TestClock.adjust(500)
          expect((yield* execute).started).toBe(1)
          yield* TestClock.adjust(100)
          expect((yield* execute).started).toBe(1)
          expect(MutableRef.get(releases)).toBe(3)
          expect(yield* batch.await).toEqual(["PRIVATE_SUCCESS"])
          const [child] = yield* Stream.runCollect(batch.children)
          assert.ok(child)
          const events = yield* Stream.runCollect(admin.events(child.id))

          expect(Array.flatMap(events, (event) => Option.toArray(Option.fromNullishOr(event.retry)))).toEqual(
            ["Transient", "Domain"]
          )

          yield* admin.pause("default", {
            key: "PRIVATE_COMMAND",
            actor: "PRIVATE_ACTOR",
            reason: "PRIVATE_AUDIT"
          })

          expect((yield* admin.diagnostics({ publish: true })).observedAt).toBe(600)

          return { id: batch.id, childId: child.id, metrics: yield* Metric.snapshot }
        })
      )

      const { spans, logs } = snapshot()

      expect(Array.map(spans, (span) => span.name)).toEqual(
        expect.arrayContaining([
          "Jobs.submit",
          "Jobs.transaction",
          "Jobs.execute",
          "Jobs.settle",
          "Jobs.claim",
          "Jobs.operate"
        ])
      )

      const attempts = Array.filter(spans, (span) => span.name === "Jobs.execute")

      expect(Array.map(attempts, (span) => span.attributes.get("job.id"))).toEqual([
        id,
        childId,
        childId,
        childId
      ])

      expect(attempts[0]?.attributes.get("job.children")).toBe(1)
      expect(attempts[1]?.attributes.get("job.parent")).toBe(id)
      expect(attempts[1]?.attributes.get("job.retry")).toBe("Transient")
      expect(attempts[2]?.attributes.get("job.retry")).toBe("Domain")
      expect(attempts[3]?.attributes.get("job.attempt")).toBe(3)
      expect(attempts[3]?.attributes.get("job.state")).toBe("Succeeded")

      Array.forEach(spans, (span) => {
        expect(span.status).toMatchObject({ _tag: "Ended", exit: Exit.void })
      })

      const metric = (id: string) =>
        Option.getOrUndefined(Array.findFirst(metrics, (entry) => entry.id === id))

      expect(metric("effect_jobs_claims_total")).toMatchObject({ state: { count: 4 } })
      expect(metric("effect_jobs_execution_in_flight")).toMatchObject({ state: { count: 0 } })
      expect(metric("effect_jobs_slot_wait_millis")).toBeDefined()
      expect(metric("effect_jobs_queue_latency_millis")).toBeDefined()

      expect(metric("effect_jobs_diagnostics_observed_at_millis")).toMatchObject({
        attributes: { unit: "ms" },
        state: { value: 600 }
      })

      expect(
        Array.map(
          Array.filter(metrics, (entry) => entry.id === "effect_jobs_settlements_total"),
          (entry) => entry.attributes
        )
      ).toContainEqual(expect.objectContaining({ retry: "Transient" }))

      expect(logs.length).toBeGreaterThan(0)
      expect(inspect({ spans, logs, metrics }, { depth: null })).not.toContain("PRIVATE_")
      expect(inspect(metrics, { depth: null })).not.toContain(childId)
    })
)

it.effect("distinguishes confirmed, missing and failed checks without exposing provisional values", () =>
  Effect.gen(function* () {
    const { run, snapshot } = capture()
    const lost = new Jobs.StorageError({ operation: "transaction", outcome: "Unknown", reason: "Connection" })

    const metrics = yield* run(
      Effect.gen(function* () {
        const client = yield* Jobs.Client

        const transaction: (typeof client.storage)["transaction"] = (body, prepared) =>
          Effect.andThen(client.storage.transaction(body, prepared), Effect.fail(lost))

        const offline: Jobs.Client["Service"] = {
          ...client,
          storage: {
            ...client.storage,
            transaction
          }
        }

        const submit = Work.submit("PRIVATE_BODY").pipe(
          Effect.map((job) => ({ job, secret: "PRIVATE_VALUE" }))
        )

        const attempt = (check: Effect.Effect<boolean, string>) =>
          submit.pipe(
            Jobs.transaction({
              verify: ({ secret }) => Effect.andThen(Effect.annotateCurrentSpan("secret", secret), check)
            }),
            Effect.provideService(Jobs.Client, offline)
          )

        yield* attempt(Effect.succeed(true))
        yield* Effect.exit(attempt(Effect.succeed(false)))
        yield* Effect.exit(attempt(Effect.fail("PRIVATE_FAILURE")))

        return yield* Metric.snapshot
      })
    )

    const { spans, logs } = snapshot()
    const checks = Array.filter(spans, (span) => span.name === "Jobs.transaction.verify")

    expect(Array.map(checks, (span) => span.attributes.get("jobs.verification.outcome"))).toEqual([
      "confirmed",
      "unconfirmed",
      "failed"
    ])

    expect(
      Array.some(spans, (span) => span.attributes.get("jobs.transaction.outcome") === "reconciled")
    ).toBe(true)

    expect(Array.some(spans, (span) => span.attributes.get("job.submission") === "Inserted")).toBe(true)

    expect(
      Array.filter(metrics, (metric) => metric.id === "effect_jobs_transaction_verifications_total")
    ).toHaveLength(3)

    expect(inspect({ spans, logs, metrics }, { depth: null })).not.toContain("PRIVATE_")
  })
)

it.effect("leaves a failed settlement to recovery and reports uncertainty without a handler replay", () =>
  Effect.gen(function* () {
    const { run, snapshot } = capture()
    const attempts = MutableRef.make(0)

    const rejected = new Jobs.StorageError({
      operation: "transaction",
      outcome: "Unknown",
      reason: "Connection"
    })

    const defect = new Error("PRIVATE_DRIVER_DETAIL")
    const cause = Cause.combine(Cause.fail(rejected), Cause.die(defect))

    const handler = Work.handle((input) =>
      Effect.sync(() => {
        MutableRef.increment(attempts)

        return input
      })
    )

    const metrics = yield* run(
      Effect.gen(function* () {
        const storage = yield* Jobs.Store
        const handle = yield* Work.submit("PRIVATE_BODY")

        const settle = () => Effect.failCause(cause)

        const exit = yield* Jobs.drain().pipe(
          Effect.provide(Jobs.worker(handler)),
          Effect.provideService(Jobs.Store, {
            ...storage,
            settle
          }),
          Effect.exit
        )

        expect(Exit.isFailure(exit) && Cause.hasDies(exit.cause)).toBe(true)
        expect((yield* handle.status)._tag).toBe("Running")

        return yield* Metric.snapshot
      })
    )

    const { spans, logs } = snapshot()
    expect(MutableRef.get(attempts)).toBe(1)

    expect(
      Option.getOrUndefined(
        Array.findFirst(metrics, (metric) => metric.id === "effect_jobs_execution_in_flight")
      )?.state
    ).toMatchObject({
      count: 0
    })

    expect(Array.some(metrics, (metric) => metric.id === "effect_jobs_settlements_total")).toBe(false)
    const settlement = Option.getOrUndefined(Array.findFirst(spans, (span) => span.name === "Jobs.settle"))
    assert.ok(settlement)
    expect(settlement.attributes.get("jobs.outcome")).toBe("unknown")
    expect(settlement.attributes.get("jobs.cause_kind")).toBe("mixed")
    expect(inspect({ spans, logs, metrics }, { depth: null })).not.toContain("PRIVATE_")
  })
)

it.effect(
  "uses the current invocation's tracer and metric registry after the installation scope has returned",
  () =>
    Effect.gen(function* () {
      const { run, snapshot } = capture()
      const installed = MutableRef.make<ReadonlyArray<Tracer.NativeSpan>>([])

      const span: Tracer.Tracer["span"] = (options) => {
        const created = new Tracer.NativeSpan(options)
        MutableRef.update(installed, Array.append(created))

        return created
      }

      const old = Tracer.make({
        span
      })

      const metrics = yield* run(
        Effect.scoped(
          Effect.gen(function* () {
            const context = yield* Layer.build(Jobs.worker(Work.handle(Effect.succeed))).pipe(
              Effect.withSpan("install"),
              Effect.withTracer(old),
              Effect.provideService(Metric.MetricRegistry, new Map())
            )

            yield* Work.submit("input")
            yield* Effect.provideContext(Jobs.drain(), context)

            return yield* Metric.snapshot
          })
        )
      )

      const { spans } = snapshot()
      expect(Array.map(MutableRef.get(installed), (span) => span.name)).toEqual(["install"])
      const cycle = Option.getOrUndefined(Array.findFirst(spans, (span) => span.name === "Jobs.drain"))
      assert.ok(cycle)

      expect(
        Option.getOrUndefined(Array.findFirst(spans, (span) => span.name === "Jobs.execute"))?.traceId
      ).toBe(cycle.traceId)

      expect(
        Option.getOrUndefined(Array.findFirst(metrics, (entry) => entry.id === "effect_jobs_claims_total"))
          ?.state
      ).toMatchObject({
        count: 1
      })
    })
)

it.effect.each([-1, 1.5, 2, NaN, Infinity])(
  "rejects invalid recovery count %s before claiming or reporting it",
  (count) =>
    Effect.gen(function* () {
      const { run } = capture()

      const metrics = yield* run(
        Effect.gen(function* () {
          const storage = yield* Jobs.Store
          const handle = yield* Work.submit("test")

          const recover = () => Effect.succeed(count)

          const failure = yield* Jobs.drain({ limit: 1 }).pipe(
            Effect.provide(Jobs.worker(Work.handle(Effect.succeed))),
            Effect.provideService(Jobs.Store, { ...storage, recover }),
            Effect.flip
          )

          expect(failure._tag).toBe("StorageError")
          expect((yield* handle.status)._tag).toBe("Queued")

          return yield* Metric.snapshot
        })
      )

      expect(Array.some(metrics, (entry) => entry.id === "effect_jobs_recoveries_total")).toBe(false)
    })
)

it.effect("measures elapsed time independently of wall clock rollback", () =>
  Effect.gen(function* () {
    const wall = MutableRef.make(2_000_000_000n)
    const monotonic = MutableRef.make(0n)

    const currentTimeMillisUnsafe = () => Number(MutableRef.get(wall) / 1_000_000n)

    const currentTimeMillis = Effect.sync(currentTimeMillisUnsafe)

    const currentTimeNanosUnsafe = () => MutableRef.get(wall)

    const currentTimeNanos = Effect.sync(currentTimeNanosUnsafe)

    const monotonicTimeNanosUnsafe = () => MutableRef.get(monotonic)

    const monotonicTimeNanos = Effect.sync(monotonicTimeNanosUnsafe)

    const sleep = () => Effect.never

    const clock: Clock.Clock = {
      currentTimeMillisUnsafe,
      currentTimeMillis,
      currentTimeNanosUnsafe,
      currentTimeNanos,
      monotonicTimeNanosUnsafe,
      monotonicTimeNanos,
      sleep
    }

    const metrics = yield* Effect.sync(() => {
      MutableRef.update(wall, (value) => value - 1_500_000_000n)
      MutableRef.update(monotonic, (value) => value + 12_500_000n)
    }).pipe(
      Telemetry.observe("Jobs.execute"),
      Effect.andThen(Metric.snapshot),
      Effect.provideService(Clock.Clock, clock),
      Effect.provideService(Metric.MetricRegistry, new Map())
    )

    expect(
      Option.getOrUndefined(
        Array.findFirst(metrics, (entry) => entry.id === "effect_jobs_operation_duration_millis")
      )
    ).toMatchObject({
      type: "Histogram",
      attributes: { unit: "ms" },
      state: { count: 1, sum: 12.5 }
    })
  })
)
