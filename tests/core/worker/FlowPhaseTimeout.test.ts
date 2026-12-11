import { Cause, Deferred, Effect, Fiber, Logger, Metric, Schema, Tracer } from "effect"
import { TestClock } from "effect/testing"
import { expect, it } from "vitest"
import * as Job from "../../../src/Job.js"
import { JobPersistenceError } from "../../../src/JobEnqueue.js"
import * as JobFlow from "../../../src/JobFlow.js"
import * as Codec from "../../../src/JobPayloadCodec.js"
import * as Queue from "../../../src/JobQueue.js"
import { JobOwnershipLost } from "../../../src/JobStore.js"
import { JobWorker } from "../../../src/JobWorker.js"
import { installedHandlers } from "../../../src/internal/flow/Handlers.js"
import { drainWithOptions } from "../../../src/internal/worker/Drain.js"
import { addressKey, type FlowRuntime } from "../../../src/internal/worker/Handler.js"
import { makeWithHandlers } from "../../../src/internal/worker/Runtime.js"
import { harness, policy as defaultPolicy } from "./Harness.js"

const responseBudget = 100
const policy = { ...defaultPolicy, attemptTimeoutMillis: 1_000 }

const setup = Effect.fnUntraced(function* (
  phase: Effect.Effect<
    "Collect" | null,
    Cause.TimeoutError | JobOwnershipLost | JobPersistenceError
  >,
  handler: Effect.Effect<void> = Effect.void,
  standalone = false
) {
  const queue = yield* Queue.make("phase-timeout")
  const job = yield* Job.make({ name: "standalone", payload: Schema.String })
  const flow = yield* JobFlow.make({
    name: "flow-root",
    payload: Schema.String,
    children: { child: { job, queue } }
  })
  const readsPhase = yield* Deferred.make<void>()
  const entersHandler = yield* Deferred.make<void>()
  const runHandler = Deferred.succeed(entersHandler, undefined).pipe(
    Effect.andThen(handler)
  )
  const installed = yield* JobFlow.handlers(flow, queue, {
    fanOut: () => Effect.die("unexpected fan-out"),
    collect: () => runHandler,
    children: { child: () => runHandler }
  })
  const installation = installedHandlers(installed)!
  const handlers = new Map(
    installation.handlers.map((entry) => [addressKey(entry.catalog), entry])
  )
  const test = harness(
    [
      {
        catalog: standalone
          ? installation.children[0]!.handler.catalog
          : installation.parent,
        policy,
        encoded: yield* Codec.encodeJobPayload(Schema.String, "input"),
        producer: { operation: "test.phase", operationId: "one", slot: "run" }
      }
    ],
    responseBudget
  )
  const spans: Tracer.NativeSpan[] = []
  const tracer = Tracer.make({
    span(options) {
      const span = new Tracer.NativeSpan(options)
      spans.push(span)
      return span
    }
  })
  const unexpected = () => Effect.die("unexpected flow storage call")
  const flowPort: FlowRuntime<Effect.Error<typeof phase>> = {
    phase: (ownership) =>
      Effect.sync(() => {
        expect(ownership.leaseToken).toBe(test.calls.claims[0]?.leaseToken)
        expect(ownership.jobId).toBe(test.rows[0]?.snapshot.jobId)
      }).pipe(
        Effect.andThen(Deferred.succeed(readsPhase, undefined)),
        Effect.andThen(phase)
      ),
    preparePublish: unexpected,
    readPage: unexpected,
    finalizeResult: unexpected,
    reconcileResult: unexpected
  }
  const worker = yield* makeWithHandlers(
    test.store,
    { catalog: installation.handlers, operationResponseBudgetMillis: responseBudget },
    { immutable: true, find: (catalog) => handlers.get(addressKey(catalog)) },
    flowPort
  )
  const drain = drainWithOptions({
    queue,
    localConcurrency: 1,
    claimLimitPerRun: 1,
    recoveryLimitPerRun: 1
  }).pipe(
    Effect.provideService(JobWorker, worker),
    Effect.provideService(Metric.MetricRegistry, new Map()),
    Effect.withTracer(tracer)
  )
  return { drain, spans, readsPhase, entersHandler, ...test }
})

const assertAbandoned = (test: Effect.Success<ReturnType<typeof setup>>) => {
  expect(test.rows[0]?.snapshot).toMatchObject({ state: "Active", finalizedAttempts: 0 })
  expect(test.calls.finalizations).toHaveLength(0)
  expect(test.calls.finalizationReconciliations).toHaveLength(0)
  expect(test.calls.releases).toBe(0)
  expect(test.spans.some((span) => span.name === "effect-jobs.finalize")).toBe(false)
}

it.each([
  {
    name: "worker response budget",
    phase: Effect.never,
    outcome: "failure",
    causeKind: "failure",
    advanceClock: true
  },
  {
    name: "storage TimeoutError",
    phase: Effect.fail(new Cause.TimeoutError()),
    outcome: "failure",
    causeKind: "failure"
  },
  {
    name: "storage failure",
    phase: Effect.fail(new JobOwnershipLost()),
    outcome: "failure",
    causeKind: "failure"
  },
  {
    name: "unknown storage outcome",
    phase: Effect.fail(
      new JobPersistenceError({ reason: "storage-failure", commitKnowledge: "Unknown" })
    ),
    outcome: "unknown",
    causeKind: "failure"
  },
  {
    name: "raw timeout-shaped defect",
    phase: Effect.die(new Cause.TimeoutError()),
    outcome: "failure",
    causeKind: "defect"
  },
  {
    name: "interruption",
    phase: Effect.interrupt,
    outcome: "interrupted",
    causeKind: "interrupted"
  }
])("stops at the phase lookup for $name", async (scenario) => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const test = yield* setup(scenario.phase)
      const fiber = yield* test.drain.pipe(Effect.forkChild)
      yield* Deferred.await(test.readsPhase)
      if (scenario.advanceClock) {
        yield* TestClock.adjust(responseBudget - 1)
        expect(fiber.pollUnsafe()).toBeUndefined()
        yield* TestClock.adjust(1)
      }
      expect(yield* Fiber.join(fiber)).toMatchObject({ _tag: "MoreWork", claimed: 1 })
      assertAbandoned(test)
      expect(yield* Deferred.isDone(test.entersHandler)).toBe(false)
      expect(test.spans.some((span) => span.name === "effect-jobs.execute")).toBe(false)
      const attempts = test.spans.filter((span) => span.name === "effect-jobs.attempt")
      expect(attempts.map((span) => Object.fromEntries(span.attributes))).toMatchObject([
        {
          "jobs.phase": "protocol",
          "jobs.attempt_phase": "validation",
          "jobs.outcome": scenario.outcome,
          "jobs.result": "none",
          "jobs.cause_kind": scenario.causeKind,
          "jobs.reason_count_bucket": "1"
        }
      ])
    }).pipe(Effect.provide([TestClock.layer(), Logger.layer([])]))
  )
})

it("reports timeout when the owning attempt deadline interrupts collect", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const test = yield* setup(Effect.succeed("Collect"), Effect.never)
      const fiber = yield* test.drain.pipe(Effect.forkChild)
      yield* Deferred.await(test.entersHandler)
      yield* TestClock.adjust(policy.attemptTimeoutMillis - 1)
      expect(fiber.pollUnsafe()).toBeUndefined()
      yield* TestClock.adjust(1)
      yield* Fiber.join(fiber)
      assertAbandoned(test)
      expect(
        test.spans
          .find((span) => span.name === "effect-jobs.execute")
          ?.attributes.get("jobs.outcome")
      ).toBe("interrupted")
      expect(
        test.spans
          .find((span) => span.name === "effect-jobs.attempt")
          ?.attributes.get("jobs.outcome")
      ).toBe("timeout")
    }).pipe(Effect.provide([TestClock.layer(), Logger.layer([])]))
  )
})

it("still executes and finalizes a standalone claim when the phase read returns null", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const test = yield* setup(Effect.succeed(null), Effect.void, true)
      yield* test.drain
      expect(yield* Deferred.isDone(test.entersHandler)).toBe(true)
      expect(test.calls.finalizations).toHaveLength(1)
      expect(test.rows[0]?.snapshot).toMatchObject({
        state: "Completed",
        finalizedAttempts: 1
      })
    }).pipe(Effect.provide([TestClock.layer(), Logger.layer([])]))
  )
})
