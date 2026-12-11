import assert from "node:assert/strict"
import {
  Cause,
  Clock,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Logger,
  Metric,
  Queue,
  References,
  Tracer
} from "effect"
import { TestClock } from "effect/testing"
import { expect, it } from "vitest"
import { define } from "../../../src/FailureCode.js"
import { JobPersistenceError } from "../../../src/JobEnqueue.js"
import { JobFailures } from "../../../src/JobFailure.js"
import { classify, observe, trackExecution } from "../../../src/JobTelemetry.js"
import { PostgreSqlFailure } from "../../../src/postgresql/PostgreSqlTransaction.js"

it("classifies raw and portable unknown commit outcomes as unknown", () => {
  for (const commitKnowledge of ["Unknown", "NotCommitted"] as const) {
    const expected = commitKnowledge === "Unknown" ? "unknown" : "failure"
    assert.equal(
      classify(Exit.fail(new PostgreSqlFailure({ commitKnowledge })), "provisional"),
      expected
    )
    const portable = new JobPersistenceError({
      reason: "storage-failure",
      commitKnowledge
    })
    assert.equal(classify(Exit.fail(portable), "provisional"), expected)
  }
})

const code = define({ probe: "synthetic_probe" }).probe
for (const tag of ["Retry", "Dead", "Isolate", "OutcomeUnknown"] as const) {
  it(`classifies only single expected ${tag}; mixed Causes retain all reasons`, async () => {
    const failure = JobFailures[tag]({ code })
    const effect = Effect.fail(failure).pipe(observe("execute", "handler"))
    const exit = await Effect.runPromiseExit(
      effect.pipe(Effect.provide(Logger.layer([])))
    )
    assert.equal(
      classify(exit, "handler"),
      tag === "OutcomeUnknown" ? "unknown" : tag.toLowerCase()
    )
    assert.ok(Exit.isFailure(exit))
    assert.equal(exit.cause.reasons.length, 1)
    const reason = exit.cause.reasons[0]!
    assert.ok(Cause.isFailReason(reason))
    assert.equal(reason.error, failure)
    const mixed = Exit.failCause(
      Cause.combine(Cause.fail(failure), Cause.die("SYNTHETIC"))
    )
    assert.equal(classify(mixed, "handler"), "failure")
  })
}

it("isolates labels and registry, uses annotations, balances in-flight on real interruption and reuse", async () => {
  const logs: Array<ReturnType<typeof Logger.formatStructured.log>> = []
  const spans: Tracer.NativeSpan[] = []
  const logger = Logger.make((event) => logs.push(Logger.formatStructured.log(event)))
  const tracer = Tracer.make({
    span(options) {
      const span = new Tracer.NativeSpan(options)
      spans.push(span)
      return span
    }
  })
  const registry = new Map()
  const inFlight = Effect.map(Metric.snapshot, (samples) => {
    const series = samples.filter(
      (sample) => sample.id === "effect_jobs_execution_in_flight"
    )
    assert.equal(series.length, 1)
    const [sample] = series
    assert.ok(sample?.type === "Counter")
    assert.deepEqual(sample.attributes ?? {}, {})
    return sample.state.count
  })
  await Effect.runPromise(
    Effect.gen(function* () {
      const entries = yield* Queue.unbounded<number>()
      const finish = yield* Deferred.make<void>()
      const reused = Effect.gen(function* () {
        yield* Queue.offer(entries, yield* Effect.fiberId)
        yield* Deferred.await(finish)
      }).pipe(observe("execute", "handler"), trackExecution)
      const first = yield* Effect.forkChild(reused)
      const second = yield* Effect.forkChild(reused)
      assert.deepEqual(
        new Set([yield* Queue.take(entries), yield* Queue.take(entries)]),
        new Set([first.id, second.id])
      )
      assert.equal(yield* inFlight, 2)
      yield* Deferred.succeed(finish, undefined)
      yield* Fiber.join(first)
      yield* Fiber.join(second)
      assert.equal(yield* inFlight, 0)

      for (const tracked of [true, false]) {
        const entered = yield* Deferred.make<void>()
        const work = Deferred.succeed(entered, undefined).pipe(
          Effect.andThen(Effect.never)
        )
        const fiber = yield* Effect.forkChild(tracked ? work.pipe(trackExecution) : work)
        yield* Deferred.await(entered)
        const live = yield* inFlight
        yield* Fiber.interrupt(fiber)
        const exit = yield* Fiber.await(fiber)
        assert.ok(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause))
        // The untracked control passes the old final-zero check.
        assert.equal(yield* inFlight, 0)
        assert.equal(live, tracked ? 1 : 0)
      }

      const samples = yield* Metric.snapshot
      assert.ok(samples.length >= 3)
      for (const sample of samples) {
        assert.equal(sample.attributes?.["request.id"], undefined)
      }
      const total = samples.filter(
        (sample) => sample.id === "effect_jobs_operation_total"
      )
      assert.equal(
        total.reduce(
          (n, metric) => n + (metric.type === "Counter" ? Number(metric.state.count) : 0),
          0
        ),
        2
      )
      assert.ok(
        samples.some(
          (sample) =>
            sample.id === "effect_jobs_operation_duration_millis" &&
            sample.attributes?.unit === "ms"
        )
      )
    }).pipe(
      Effect.provideService(Metric.MetricRegistry, registry),
      Effect.provideService(Metric.CurrentMetricAttributes, {
        "request.id": "SYNTHETIC_REQUEST"
      }),
      Effect.provideService(References.MinimumLogLevel, "Debug"),
      Effect.provideService(Tracer.Tracer, tracer),
      Effect.provide(Logger.layer([logger]))
    )
  )
  assert.equal(logs.length, 2)
  assert.equal(logs[0]!.annotations["jobs.operation"], "execute")
  assert.equal(logs[0]!.message, "effect-jobs operation completed")
  assert.ok(
    spans.length === 2 &&
      spans.every(
        (span) =>
          span.status._tag === "Ended" &&
          Exit.isSuccess(span.status.exit) &&
          span.status.exit.value === undefined
      )
  )
  assert.equal(JSON.stringify(logs).includes("SYNTHETIC_REQUEST"), false)
})

it("reports owning deadline as timeout while the handler accurately reports interruption", async () => {
  const spans: Tracer.NativeSpan[] = []
  const tracer = Tracer.make({
    span(options) {
      const span = new Tracer.NativeSpan(options)
      spans.push(span)
      return span
    }
  })
  const exit = await Effect.runPromise(
    Effect.gen(function* () {
      const fiber = yield* Effect.never.pipe(
        observe("execute", "handler"),
        Effect.timeout(10),
        observe("attempt", "protocol"),
        Effect.forkChild
      )
      yield* TestClock.adjust(10)
      return yield* Fiber.await(fiber)
    }).pipe(
      Effect.provide(TestClock.layer()),
      Effect.withTracer(tracer),
      Effect.provide(Logger.layer([]))
    )
  )
  assert.ok(Exit.isFailure(exit))
  assert.equal(
    spans
      .find((span) => span.name === "effect-jobs.execute")!
      .attributes.get("jobs.outcome"),
    "interrupted"
  )
  assert.equal(
    spans
      .find((span) => span.name === "effect-jobs.attempt")!
      .attributes.get("jobs.outcome"),
    "timeout"
  )
})

it("measures elapsed milliseconds even when the wall clock moves backwards", async () => {
  let wallNanos = 2_000_000_000n
  let monotonicNanos = 0n
  const clock: Clock.Clock = {
    currentTimeMillisUnsafe: () => Number(wallNanos / 1_000_000n),
    currentTimeMillis: Effect.sync(() => Number(wallNanos / 1_000_000n)),
    currentTimeNanosUnsafe: () => wallNanos,
    currentTimeNanos: Effect.sync(() => wallNanos),
    monotonicTimeNanosUnsafe: () => monotonicNanos,
    monotonicTimeNanos: Effect.sync(() => monotonicNanos),
    sleep: () => Effect.never
  }
  const samples = await Effect.runPromise(
    Effect.sync(() => {
      wallNanos -= 1_500_000_000n
      monotonicNanos += 12_500_000n
    }).pipe(
      observe("execute", "handler"),
      Effect.andThen(Metric.snapshot),
      Effect.provideService(Clock.Clock, clock),
      Effect.provideService(Metric.MetricRegistry, new Map()),
      Effect.provide(Logger.layer([]))
    )
  )
  const histogram = samples.find(
    (sample) => sample.id === "effect_jobs_operation_duration_millis"
  )
  assert.ok(histogram?.type === "Histogram")
  assert.equal(histogram.attributes?.unit, "ms")
  assert.equal(histogram.state.count, 1)
  assert.equal(histogram.state.sum, 12.5)
})

it("classifies handler exits separately from protocol results and the attempt deadline", async () => {
  const logs: Array<ReturnType<typeof Logger.formatStructured.log>> = []
  const logger = Logger.make((event) => logs.push(Logger.formatStructured.log(event)))
  // An application success value can have a tag that coincides with a protocol result.
  const value = JobFailures.Retry({ code })
  const timeout = new Cause.TimeoutError("SYNTHETIC_HANDLER_TIMEOUT")
  const exits = await Effect.runPromise(
    Effect.all([
      Effect.succeed(value).pipe(observe("execute", "handler"), Effect.exit),
      Effect.fail(timeout).pipe(observe("invoke", "handler"), Effect.exit),
      Effect.succeed(value).pipe(observe("attempt", "protocol"), Effect.exit)
    ]).pipe(
      Effect.provide(Logger.layer([logger])),
      Effect.provideService(References.MinimumLogLevel, "Debug")
    )
  )
  assert.ok(Exit.isSuccess(exits[0]))
  assert.equal(exits[0].value, value)
  assert.ok(Exit.isFailure(exits[1]))
  assert.equal(Cause.findErrorOption(exits[1].cause).valueOrUndefined, timeout)
  assert.ok(Exit.isSuccess(exits[2]))
  assert.equal(exits[2].value, value)
  expect(logs).toHaveLength(3)
  expect(logs.map((log) => log.annotations)).toMatchObject([
    { "jobs.operation": "execute", "jobs.outcome": "success", "jobs.result": "none" },
    { "jobs.operation": "invoke", "jobs.outcome": "failure", "jobs.result": "none" },
    { "jobs.operation": "attempt", "jobs.outcome": "retry", "jobs.result": "Retry" }
  ])
  expect(JSON.stringify(logs)).not.toContain("SYNTHETIC_HANDLER_TIMEOUT")
})
