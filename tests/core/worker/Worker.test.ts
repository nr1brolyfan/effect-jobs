import * as FailureCodes from "../../../src/FailureCode.js"
import assert from "node:assert/strict"
import { inspect } from "node:util"
import {
  Cause,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  Logger,
  Metric,
  Schema,
  Semaphore,
  Tracer
} from "effect"
import { TestClock } from "effect/testing"
import { it } from "vitest"
import * as Job from "../definitions/ProtocolJob.js"
import * as Queue from "../../../src/JobQueue.js"
import * as Consumer from "../definitions/ProtocolConsumer.js"
import * as Codec from "../../../src/JobPayloadCodec.js"
import * as Payload from "../../../src/JobPayload.js"
import * as Policy from "../../../src/JobPolicy.js"
import { JobFailures } from "../../../src/JobFailure.js"
import { JobPersistenceError } from "../../../src/JobEnqueue.js"
import { JobRegistry, layer as registryLayer } from "../definitions/ProtocolRegistry.js"
import * as Worker from "./ProtocolWorker.js"
import { drain } from "./ProtocolWorker.js"
import { drainWithOptions } from "../../../src/internal/worker/Drain.js"
import { WorkerCapability } from "../../../src/internal/worker/Capability.js"
import { withJoinedTransaction } from "../../../src/internal/JobTransaction.js"
import { EnqueueResult } from "../../../src/JobContract.js"
import { JobId } from "../../../src/JobId.js"
import { JobFinalizations } from "../../../src/JobLifecycle.js"
import {
  ClaimReconciliation,
  ClaimResult,
  FinalizationReconciliation,
  FinalizationResult,
  JobOwnershipLost
} from "../../../src/JobStore.js"
import { harness, policy } from "./Harness.js"
import type { PreparedJob, HandlerInput } from "../../../src/JobContract.js"
import type { JobFailure } from "../../../src/JobFailure.js"
import type { JobStoreService } from "../../../src/JobStore.js"
import * as Retry from "../../../src/JobRetryPolicy.js"

const queue = Effect.runSync(Queue.make("worker-tests"))
const definition = Effect.runSync(
  Job.make({
    queue,
    name: "neutral.job",
    version: 1,
    payload: Schema.Struct({ value: Schema.String }),
    encodePayload: Codec.encodeJobPayload
  })
)
const consumer = (claimLimitPerRun = 5, localConcurrency = 1, recoveryLimitPerRun = 1) =>
  Effect.runSync(
    Consumer.make(queue, { claimLimitPerRun, localConcurrency, recoveryLimitPerRun })
  )
const seed = Effect.fnUntraced(function* (count = 1, jobPolicy = policy) {
  const prepared = yield* Effect.forEach(
    Array.from({ length: count }, (_, index) => index),
    Effect.fnUntraced(function* (index) {
      let captured: PreparedJob | undefined
      const jobId = yield* Schema.decodeEffect(JobId)(`seed-${index}`)
      yield* withJoinedTransaction(
        (job) =>
          Effect.sync(() => {
            captured = job
            return EnqueueResult.Inserted({ jobId })
          }),
        (tx) =>
          definition.enqueueInTransaction(tx, {
            payload: { value: "PAYLOAD_SENTINEL" },
            producer: {
              operation: "test.produce",
              operationId: `OPERATION_SENTINEL-${index}`,
              slot: "send"
            },
            policy: jobPolicy
          })
      )
      assert(captured !== undefined)
      return captured
    }),
    { concurrency: 1 }
  )
  return harness(prepared)
})
const make = <E>(
  store: JobStoreService<E>,
  execute: (
    input: HandlerInput<{ readonly value: string }>
  ) => Effect.Effect<void, JobFailure> = () => Effect.void
) =>
  Effect.gen(function* () {
    yield* Layer.build(definition.handlerLayer(execute, Codec.decodeJobPayload))
    return yield* Worker.make(store, {
      catalog: [definition],
      operationResponseBudgetMillis: 100
    })
  })
const run = <A, E>(
  program: Effect.Effect<A, E, JobRegistry | import("effect").Scope.Scope>
) =>
  Effect.runPromise(
    program.pipe(
      Effect.provide(Layer.mergeAll(registryLayer, TestClock.layer(), Logger.layer([]))),
      Effect.scoped
    )
  )

it("runs on the explicitly selected pinned Node or Bun runtime", () => {
  if (process.env.WORKER_TEST_RUNTIME === "bun") {
    assert.equal(process.versions.bun, "1.4.2")
  } else if (process.env.WORKER_TEST_RUNTIME === "node") {
    assert.equal(process.versions.bun, undefined)
    assert.equal(process.versions.node, "24.15.0")
  }
})

it("executes a neutral schema-defined job on the real codec/registry/lifecycle engine", async () => {
  await run(
    Effect.gen(function* () {
      const test = yield* seed(2)
      const inputs: Array<HandlerInput<{ readonly value: string }>> = []
      const worker = yield* make(test.store, (input) =>
        Effect.sync(() => {
          assert.equal(test.isLocked(), false)
          inputs.push(input)
          assert.deepEqual(Object.keys(input.context).sort(), [
            "catalog",
            "jobId",
            "nextFinalizationNumber",
            "producer"
          ])
        })
      )
      const result = yield* drain(consumer()).pipe(
        Effect.provideService(Worker.JobWorker, worker)
      )
      assert.deepEqual(result, { _tag: "Idle", claimed: 2, recovered: 0 })
      assert.equal(inputs.length, 2)
      assert.equal(inputs[0]!.context.nextFinalizationNumber, 1)
      assert.equal(test.rows[0]!.snapshot.state, "Completed")
      assert.equal(test.rows[0]!.snapshot.finalizedAttempts, 1)
    })
  )
})

for (const [name, failure, state] of [
  [
    "retry",
    JobFailures.Retry({
      code: FailureCodes.define({ value: "provider_rejected" }).value
    }),
    "RetryScheduled"
  ],
  [
    "dead",
    JobFailures.Dead({ code: FailureCodes.define({ value: "permanent" }).value }),
    "Dead"
  ],
  [
    "isolate",
    JobFailures.Isolate({ code: FailureCodes.define({ value: "invalid" }).value }),
    "Isolated"
  ],
  ["unknown", JobFailures.OutcomeUnknown(), "Active"]
] as const) {
  it(`persists only explicit ${name} using the first stored policy`, async () => {
    await run(
      Effect.gen(function* () {
        const test = yield* seed()
        const worker = yield* make(test.store, () => Effect.fail(failure))
        yield* drain(consumer(1)).pipe(Effect.provideService(Worker.JobWorker, worker))
        const row = test.rows[0]!.snapshot
        assert.equal(row.state, state)
        assert.equal(row.finalizedAttempts, name === "unknown" ? 0 : 1)
        assert.equal(row.lastFailureCode, "code" in failure ? failure.code : null)
        assert.deepEqual(
          test.calls.finalizations.map((request) => request.finalization),
          "code" in failure ? [failure] : []
        )
        if (name === "retry") {
          assert.equal(row.availableAt - row.updatedAt, 5_000)
        }
        assert.equal(test.calls.releases, 0)
      })
    )
  })
}

for (const [name, outcome] of [
  ["defect", Effect.die("RAW_ERROR_SENTINEL")],
  ["interruption", Effect.interrupt],
  [
    "typed plus defect",
    Effect.failCause(
      Cause.combine(
        Cause.fail(
          JobFailures.Retry({ code: FailureCodes.define({ value: "safe" }).value })
        ),
        Cause.die("RAW_ERROR_SENTINEL")
      )
    )
  ],
  [
    "typed plus interruption",
    Effect.failCause(
      Cause.combine(
        Cause.fail(
          JobFailures.Retry({ code: FailureCodes.define({ value: "safe" }).value })
        ),
        Cause.interrupt()
      )
    )
  ],
  [
    "two typed failures",
    Effect.failCause(
      Cause.combine(
        Cause.fail(
          JobFailures.Retry({ code: FailureCodes.define({ value: "safe" }).value })
        ),
        Cause.fail(
          JobFailures.Dead({ code: FailureCodes.define({ value: "dead" }).value })
        )
      )
    )
  ],
  [
    "malformed typed failure",
    Effect.fail({ _tag: "Retry", code: "PRIVATE BAD CODE" } as JobFailure)
  ]
] as const) {
  it(`leaves ${name} Active without release, replay or finalization`, async () => {
    await run(
      Effect.gen(function* () {
        const test = yield* seed()
        let invocations = 0
        const worker = yield* make(test.store, () =>
          Effect.sync(() => {
            invocations++
          }).pipe(Effect.andThen(outcome))
        )
        yield* drain(consumer(1)).pipe(Effect.provideService(Worker.JobWorker, worker))
        assert.equal(invocations, 1)
        assert.equal(test.calls.claims.length, 1)
        assert.equal(test.rows[0]!.snapshot.state, "Active")
        assert.equal(test.rows[0]!.snapshot.finalizedAttempts, 0)
        assert.equal(test.rows[0]!.snapshot.lastFailureCode, null)
        assert.equal(test.calls.finalizations.length, 0)
        assert.equal(test.calls.finalizationReconciliations.length, 0)
        assert.equal(test.calls.releases, 0)
      })
    )
  })
}

for (const corruption of [
  "payload",
  "projection",
  "metadata",
  "policy",
  "format"
] as const) {
  it(`isolates invalid persisted ${corruption} before the handler`, async () => {
    await run(
      Effect.gen(function* () {
        const test = yield* seed()
        const prepared = test.rows[0]!.prepared as PreparedJob
        test.rows[0]!.prepared =
          corruption === "metadata"
            ? {
                ...prepared,
                producer: {
                  operation: prepared.producer.operation,
                  slot: prepared.producer.slot,
                  operationId: ""
                }
              }
            : corruption === "policy"
              ? {
                  ...prepared,
                  policy: yield* Policy.make({
                    retry: Retry.fixed(Duration.seconds(5)).pipe(
                      Retry.maxFinalizedAttempts(4)
                    )
                  })
                }
              : {
                  ...prepared,
                  encoded: {
                    ...prepared.encoded,
                    ...(corruption === "format"
                      ? { formatVersion: 2 }
                      : corruption === "payload"
                        ? { payloadBytes: new TextEncoder().encode("{}") }
                        : { semanticProjectionBytes: new TextEncoder().encode("{}") })
                  }
                }
        let executed = 0
        const worker = yield* make(test.store, () =>
          Effect.sync(() => {
            executed++
          })
        )
        yield* drain(consumer(1)).pipe(Effect.provideService(Worker.JobWorker, worker))
        assert.equal(executed, 0)
        assert.equal(test.rows[0]!.snapshot.state, "Isolated")
        assert.equal(test.rows[0]!.snapshot.lastFailureCode, "invalid_claimed_artifact")
      })
    )
  })
}

it("does not claim unsupported durable versions or consume their counters", async () => {
  await run(
    Effect.gen(function* () {
      const test = yield* seed()
      const prepared = test.rows[0]!.prepared as PreparedJob
      const unsupported = {
        ...prepared,
        catalog: {
          queue: prepared.catalog.queue,
          name: prepared.catalog.name,
          version: 2
        }
      }
      const other = harness([unsupported])
      const worker = yield* make(other.store)
      const result = yield* drain(consumer()).pipe(
        Effect.provideService(Worker.JobWorker, worker)
      )
      assert.equal(result._tag, "Idle")
      assert.equal(other.rows[0]!.snapshot.state, "Pending")
      assert.equal(other.rows[0]!.snapshot.finalizedAttempts, 0)
      assert.deepEqual(other.calls.claims[0]!.supportedCatalog, [definition.catalog])
    })
  )
})

it("requires all catalog handlers before recovery/claim and rejects mismatched runtime concurrency", async () => {
  await run(
    Effect.gen(function* () {
      const test = yield* seed()
      const worker = yield* Worker.make(test.store, {
        catalog: [definition],
        operationResponseBudgetMillis: 100
      })
      const notReady = yield* drain(consumer()).pipe(
        Effect.provideService(Worker.JobWorker, worker),
        Effect.result
      )
      assert.equal(notReady._tag, "Failure")
      assert.equal(test.calls.claims.length, 0)
      assert.equal(test.calls.recoveries.length, 0)
      yield* Layer.build(
        definition.handlerLayer(() => Effect.void, Codec.decodeJobPayload)
      )
      yield* drain(consumer()).pipe(Effect.provideService(Worker.JobWorker, worker))
      const conflict = yield* drain(consumer(5, 2)).pipe(
        Effect.provideService(Worker.JobWorker, worker),
        Effect.result
      )
      assert.equal(conflict._tag, "Failure")
    })
  )
})

for (const tag of ["Applied", "StillOwned", "OwnershipLost", "Unknown"] as const) {
  it(`bounds unknown finalization reconciliation ${tag} without handler replay`, async () => {
    await run(
      Effect.gen(function* () {
        const test = yield* seed()
        let writes = 0
        let reconciles = 0
        let handlers = 0
        const worker = yield* make(
          {
            ...test.store,
            finalize: (request) =>
              Effect.sync(() => {
                test.calls.finalizations.push(request)
                writes++
                return FinalizationResult.Unknown()
              }),
            reconcileFinalization: (request) =>
              Effect.sync(() => {
                test.calls.finalizationReconciliations.push(request)
                reconciles++
                return FinalizationReconciliation[tag]()
              })
          },
          () =>
            Effect.sync(() => {
              handlers++
            })
        )
        yield* drain(consumer(1)).pipe(Effect.provideService(Worker.JobWorker, worker))
        assert.equal(writes, tag === "StillOwned" ? 2 : 1)
        assert.equal(reconciles, 1)
        assert.equal(handlers, 1)
        assert.equal(
          test.calls.finalizations[0],
          test.calls.finalizationReconciliations[0]
        )
        if (writes === 2) {
          assert.equal(test.calls.finalizations[0], test.calls.finalizations[1])
        }
      })
    )
  })
}

it("reconciles response-lost applied writes with original ownership and exact transition", async () => {
  await run(
    Effect.gen(function* () {
      const test = yield* seed()
      let handlers = 0
      const worker = yield* make(
        {
          ...test.store,
          claim: (request) =>
            test.store.claim(request).pipe(Effect.as(ClaimResult.Unknown())),
          finalize: (request) =>
            test.store.finalize(request).pipe(Effect.as(FinalizationResult.Unknown()))
        },
        () =>
          Effect.sync(() => {
            handlers++
          })
      )
      yield* drain(consumer(1)).pipe(Effect.provideService(Worker.JobWorker, worker))
      assert.equal(test.calls.claims.length, 1)
      assert.deepEqual(test.calls.claimReconciliations, [
        test.calls.claims[0]!.leaseToken
      ])
      assert.equal(test.calls.finalizations.length, 1)
      assert.equal(test.calls.finalizationReconciliations.length, 1)
      assert.equal(handlers, 1)
      assert.equal(test.rows[0]!.snapshot.finalizedAttempts, 1)
    })
  )
})

it("fences stale finalization snapshots even when the lease still matches", async () => {
  await run(
    Effect.gen(function* () {
      const test = yield* seed()
      const claimed = yield* test.store.claim({
        queue: queue.name,
        supportedCatalog: [definition.catalog],
        leaseToken: "dead-beef"
      })
      assert.equal(claimed._tag, "Claimed")
      const { snapshot, ownership } = claimed.claim
      const request = {
        before: snapshot,
        ownership,
        finalization: JobFinalizations.Complete()
      }
      const stale = {
        ...request,
        before: { ...snapshot, availableAt: snapshot.availableAt - 1 }
      }
      const exit = yield* Effect.exit(test.store.finalize(stale))
      assert(Exit.isFailure(exit))
      const [reason] = exit.cause.reasons
      assert.equal(exit.cause.reasons.length, 1)
      assert(reason !== undefined && Cause.isFailReason(reason))
      assert(reason.error instanceof JobOwnershipLost)
      assert.deepEqual(test.rows[0]!.snapshot, snapshot)
      assert.deepEqual(
        yield* test.store.reconcileFinalization(stale),
        FinalizationReconciliation.OwnershipLost()
      )
      assert.deepEqual(
        yield* test.store.reconcileFinalization(request),
        FinalizationReconciliation.StillOwned()
      )
      assert.deepEqual(yield* test.store.finalize(request), FinalizationResult.Applied())
      assert.deepEqual(
        yield* test.store.reconcileFinalization(request),
        FinalizationReconciliation.Applied()
      )
      assert.deepEqual(
        yield* test.store.reconcileFinalization(stale),
        FinalizationReconciliation.OwnershipLost()
      )
      assert.equal(test.rows[0]!.snapshot.finalizedAttempts, 1)
    })
  )
})

for (const tag of ["Unknown", "NotOwned"] as const) {
  it(`backs off ${tag} claim reconciliation without another claim`, async () => {
    await run(
      Effect.gen(function* () {
        const test = yield* seed()
        const worker = yield* make({
          ...test.store,
          claim: (request) =>
            test.store.claim(request).pipe(Effect.as(ClaimResult.Unknown())),
          reconcileClaim: () => Effect.succeed(ClaimReconciliation[tag]())
        })
        const result = yield* drain(consumer()).pipe(
          Effect.provideService(Worker.JobWorker, worker)
        )
        assert.deepEqual(result, {
          _tag: "Backoff",
          phase: "reconciliation",
          claimed: 0,
          recovered: 0
        })
        assert.equal(test.calls.claims.length, 1)
        assert.equal(test.calls.finalizations.length, 0)
      })
    )
  })
}

it.each(["Applied", "Unknown"] as const)(
  "backs off after one %s release of a confirmed insufficient lease",
  async (releaseOutcome) => {
    await run(
      Effect.gen(function* () {
        const test = yield* seed()
        const worker = yield* make({
          ...test.store,
          claim: (request) =>
            test.store.claim(request).pipe(Effect.as(ClaimResult.Unknown())),
          reconcileClaim: (token) =>
            test.store.reconcileClaim(token).pipe(
              Effect.map((result) => {
                assert.equal(result._tag, "Owned")
                return result._tag === "Owned"
                  ? ClaimReconciliation.InsufficientLease({
                      ownership: result.claim.ownership
                    })
                  : result
              })
            ),
          release: (ownership, phase) => {
            assert.equal(phase, "BeforeExecution")
            if (releaseOutcome === "Applied") {
              return test.store.release(ownership, phase)
            }
            return Effect.sync(() => {
              test.calls.releases++
              return FinalizationResult.Unknown()
            })
          }
        })
        const result = yield* drain(consumer()).pipe(
          Effect.provideService(Worker.JobWorker, worker)
        )
        assert.equal(result._tag, "Backoff")
        assert.equal(test.calls.claims.length, 1)
        assert.deepEqual(test.calls.claimReconciliations, [
          test.calls.claims[0]!.leaseToken
        ])
        assert.equal(test.calls.releases, 1)
        assert.equal(test.calls.finalizations.length, 0)
        assert.equal(
          test.rows[0]!.snapshot.state,
          releaseOutcome === "Applied" ? "Pending" : "Active"
        )
        assert.equal(test.rows[0]!.snapshot.finalizedAttempts, 0)
      })
    )
  }
)

for (const phase of [
  "handler",
  "finalize",
  "claim",
  "reconcile-claim",
  "reconcile-finalize",
  "release",
  "recovery"
] as const) {
  it(`bounds suspended ${phase} and returns permits`, async () => {
    await run(
      Effect.gen(function* () {
        const test = yield* seed(
          1,
          yield* Policy.make({ attemptTimeout: Duration.millis(250) })
        )
        const store = {
          ...test.store,
          ...(phase === "finalize" ? { finalize: () => Effect.never } : {}),
          ...(phase === "claim" ? { claim: () => Effect.never } : {}),
          ...(phase === "reconcile-claim" || phase === "release"
            ? {
                claim: (request: import("../../../src/JobStore.js").ClaimRequest) =>
                  test.store.claim(request).pipe(Effect.as(ClaimResult.Unknown()))
              }
            : {}),
          ...(phase === "reconcile-claim" ? { reconcileClaim: () => Effect.never } : {}),
          ...(phase === "reconcile-finalize"
            ? {
                finalize: () => Effect.succeed(FinalizationResult.Unknown()),
                reconcileFinalization: () => Effect.never
              }
            : {}),
          ...(phase === "release"
            ? {
                release: () => Effect.never,
                reconcileClaim: (token: string) =>
                  test.store.reconcileClaim(token).pipe(
                    Effect.map((result) =>
                      result._tag === "Owned"
                        ? ClaimReconciliation.InsufficientLease({
                            ownership: result.claim.ownership
                          })
                        : result
                    )
                  )
              }
            : {}),
          ...(phase === "recovery" ? { recoverExpired: () => Effect.never } : {})
        }
        const worker = yield* make(store, () =>
          phase === "handler" ? Effect.never : Effect.void
        )
        const fiber = yield* drain(consumer(1)).pipe(
          Effect.provideService(Worker.JobWorker, worker),
          Effect.forkChild
        )
        yield* Effect.yieldNow
        yield* TestClock.adjust(1_000)
        yield* Fiber.join(fiber)
        const permits = yield* worker[WorkerCapability].permits(consumer(1))
        assert.equal(yield* importPermit(permits), true)
        assert.equal(test.calls.finalizations.length, 0)
      })
    )
  })
}

const importPermit = (semaphore: Semaphore.Semaphore) =>
  Semaphore.take(semaphore, 1).pipe(
    Effect.as(true),
    Effect.ensuring(Semaphore.release(semaphore, 1))
  )

it("waits all executions and shares permits across parallel drains of the same runtime", async () => {
  await run(
    Effect.gen(function* () {
      const test = yield* seed(6)
      const gate = yield* Deferred.make<void>()
      let active = 0
      let maxActive = 0
      let finished = 0
      const worker = yield* make(test.store, () =>
        Effect.sync(() => {
          active++
          maxActive = Math.max(active, maxActive)
        }).pipe(
          Effect.andThen(Deferred.await(gate)),
          Effect.ensuring(
            Effect.sync(() => {
              active--
              finished++
            })
          )
        )
      )
      const first = yield* drain(consumer(3, 2)).pipe(
        Effect.provideService(Worker.JobWorker, worker),
        Effect.forkChild
      )
      const second = yield* drain(consumer(3, 2)).pipe(
        Effect.provideService(Worker.JobWorker, worker),
        Effect.forkChild
      )
      for (let index = 0; index < 10; index++) {
        yield* Effect.yieldNow
      }
      assert.equal(test.calls.claims.length, 2)
      assert.equal(active, 2)
      assert.equal(finished, 0)
      yield* Deferred.succeed(gate, undefined)
      assert.equal((yield* Fiber.join(first))._tag, "MoreWork")
      assert.equal((yield* Fiber.join(second))._tag, "MoreWork")
      assert.equal(finished, 6)
      assert.equal(active, 0)
      assert.equal(maxActive, 2)
    })
  )
})

for (const boundary of ["before", "after", "claim", "permit"] as const) {
  it(`shutdown ${boundary} execution releases only pre-execution ownership and no permits leak`, async () => {
    await run(
      Effect.gen(function* () {
        const test = yield* seed(3)
        const reached = yield* Deferred.make<void>()
        const held = yield* Deferred.make<void>()
        let entered = 0
        const worker = yield* make(
          {
            ...test.store,
            ...(boundary === "claim"
              ? {
                  claim: () =>
                    Deferred.succeed(reached, undefined).pipe(
                      Effect.andThen(Effect.never)
                    )
                }
              : {})
          },
          () =>
            Effect.sync(() => {
              entered++
            }).pipe(
              Effect.andThen(Deferred.succeed(reached, undefined)),
              Effect.andThen(Deferred.await(held))
            )
        )
        const permits = yield* worker[WorkerCapability].permits(consumer(1))
        if (boundary === "permit") {
          yield* Semaphore.take(permits, 1)
        }
        const fiber = yield* drainWithOptions(
          consumer(1),
          boundary === "before"
            ? {
                beforeExecutionBoundary: Deferred.succeed(reached, undefined).pipe(
                  Effect.andThen(Effect.never)
                )
              }
            : {}
        ).pipe(Effect.provideService(Worker.JobWorker, worker), Effect.forkChild)
        if (boundary === "permit") {
          yield* Effect.yieldNow
        } else {
          yield* Deferred.await(reached)
        }
        yield* Fiber.interrupt(fiber)
        if (boundary === "permit") {
          yield* Semaphore.release(permits, 1)
        }
        assert.equal(yield* importPermit(permits), true)
        assert.equal(test.calls.releases, boundary === "before" ? 1 : 0)
        assert.equal(test.calls.finalizations.length, 0)
        assert.equal(entered, boundary === "after" ? 1 : 0)
        if (boundary === "before") {
          assert.equal(test.rows[0]!.snapshot.state, "Pending")
        }
        if (boundary === "after") {
          assert.equal(test.rows[0]!.snapshot.state, "Active")
        }
      })
    )
  })
}

it("splits queue-scoped recovery into batches <=500 within the total budget", async () => {
  await run(
    Effect.gen(function* () {
      const test = harness()
      const limits: Array<number> = []
      const worker = yield* make({
        ...test.store,
        recoverExpired: (queueName, limit) =>
          Effect.sync(() => {
            assert.equal(queueName, queue.name)
            limits.push(limit)
            return limit
          })
      })
      const result = yield* drain(consumer(1, 1, 1_201)).pipe(
        Effect.provideService(Worker.JobWorker, worker)
      )
      assert.deepEqual(limits, [500, 500, 201])
      assert.deepEqual(result, { _tag: "Idle", claimed: 0, recovered: 1_201 })
    })
  )
})

it.each([
  { batch: "valid", outcome: "success", second: Effect.succeed(3), rows: 503 },
  {
    batch: "typed failure",
    outcome: "failure",
    second: Effect.fail("RECOVERY_FAILED"),
    rows: 500
  },
  {
    batch: "unknown commit",
    outcome: "unknown",
    second: Effect.fail(
      new JobPersistenceError({ reason: "storage-failure", commitKnowledge: "Unknown" })
    ),
    rows: 500
  },
  { batch: "invalid count", outcome: "failure", second: Effect.succeed(6), rows: 500 },
  {
    batch: "mixed cause",
    outcome: "failure",
    second: Effect.failCause(
      Cause.combine(Cause.die("RECOVERY_DEFECT"), Cause.interrupt())
    ),
    rows: 500
  },
  { batch: "timed out", outcome: "timeout", second: Effect.never, rows: 500 },
  {
    batch: "externally interrupted",
    outcome: "interrupted",
    second: Effect.never,
    rows: 500
  }
] as const)(
  "counts acknowledged recovery batches once (second batch: $batch)",
  async (scenario) => {
    const secondBatch: Effect.Effect<number, string | JobPersistenceError> =
      scenario.second
    await run(
      Effect.gen(function* () {
        const test = harness()
        const enteredSecond = yield* Deferred.make<void>()
        const limits: number[] = []
        const worker = yield* make<JobOwnershipLost | string | JobPersistenceError>({
          ...test.store,
          recoverExpired: (queueName, limit) => {
            assert.equal(queueName, queue.name)
            limits.push(limit)
            return limits.length === 1
              ? Effect.succeed(limit)
              : Deferred.succeed(enteredSecond, undefined).pipe(
                  Effect.andThen(secondBatch)
                )
          }
        })
        const fiber = yield* drain(consumer(1, 1, 505)).pipe(
          Effect.provideService(Worker.JobWorker, worker),
          Effect.forkChild
        )
        yield* Deferred.await(enteredSecond)
        if (scenario.outcome === "timeout") {
          yield* TestClock.adjust(100)
        }
        if (scenario.outcome === "interrupted") {
          yield* Fiber.interrupt(fiber)
          const exit = yield* Fiber.await(fiber)
          assert(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause))
        } else {
          assert.deepEqual(
            yield* Fiber.join(fiber),
            scenario.outcome === "success"
              ? { _tag: "Idle", claimed: 0, recovered: 503 }
              : {
                  _tag: "Backoff",
                  phase: "recovery",
                  claimed: 0,
                  recovered: 500,
                  ...(scenario.outcome === "unknown" || scenario.outcome === "timeout"
                    ? { commitKnowledge: "Unknown" }
                    : {})
                }
          )
        }
        assert.deepEqual(limits, [500, 5])
        assert.equal(test.calls.claims.length, scenario.outcome === "success" ? 1 : 0)

        const samples = yield* Metric.snapshot
        const operations = samples.filter(
          (sample) =>
            sample.id === "effect_jobs_operation_total" &&
            sample.attributes?.["jobs.operation"] === "recover-expired"
        )
        assert.equal(operations.length, 1)
        const operation = operations[0]
        assert(operation?.type === "Counter")
        assert.equal(operation.state.count, 1)
        assert.equal(operation.attributes?.["jobs.outcome"], scenario.outcome)

        const rows = samples.filter(
          (sample) => sample.id === "effect_jobs_maintenance_rows_total"
        )
        assert.equal(rows.length, 1, "expected one recovery row counter series")
        const recovered = rows[0]
        assert(recovered?.type === "Counter")
        assert.deepEqual(recovered.attributes, { "jobs.operation": "recover-expired" })
        assert.equal(recovered.state.count, scenario.rows)
      }).pipe(
        Effect.provideService(Metric.MetricRegistry, new Map()),
        Effect.provideService(Metric.CurrentMetricAttributes, {
          "request.id": "SYNTHETIC_REQUEST"
        })
      )
    )
  }
)

it("runs notification and protected OTP-style adapters on the SAME generic engine", async () => {
  await run(
    Effect.gen(function* () {
      const notification = yield* Job.make({
        queue,
        name: "security.notification",
        version: 1,
        payload: Schema.Struct({
          userId: Schema.String,
          event: Schema.Literals(["registered", "password-changed"])
        }),
        encodePayload: Codec.encodeJobPayload
      })
      const otp = yield* Job.make({
        queue,
        name: "email.otp",
        version: 1,
        payload: Schema.Struct({
          challengeId: Schema.String,
          destination: Schema.String,
          code: Payload.protected(
            Schema.Struct({ envelope: Schema.String, fingerprint: Schema.String })
          )
        }),
        encodePayload: Codec.encodeJobPayload
      })
      const jobs: Array<PreparedJob> = []
      const jobId = yield* Schema.decodeEffect(JobId)("pattern")
      const txBody = withJoinedTransaction(
        (job) =>
          Effect.sync(() => {
            jobs.push(job)
            return EnqueueResult.Inserted({ jobId })
          }),
        (tx) =>
          Effect.gen(function* () {
            yield* notification.enqueueInTransaction(tx, {
              policy,
              producer: { operation: "auth.register", operationId: "a", slot: "notify" },
              payload: { userId: "subject", event: "registered" }
            })
            yield* otp.enqueueInTransaction(tx, {
              policy,
              producer: { operation: "auth.issue", operationId: "b", slot: "deliver" },
              payload: {
                challengeId: "challenge",
                destination: "protected-recipient",
                code: { envelope: "ciphertext", fingerprint: "keyed-fingerprint" }
              }
            })
          })
      )
      yield* txBody
      const test = harness(jobs)
      const events: Array<string> = []
      yield* Layer.build(
        notification.handlerLayer(
          (input) =>
            Effect.sync(() => {
              assert.equal(test.isLocked(), false)
              events.push(input.payload.event)
            }),
          Codec.decodeJobPayload
        )
      )
      yield* Layer.build(
        otp.handlerLayer(
          (input) =>
            Effect.sync(() => {
              assert.equal(test.isLocked(), false)
              // Application-owned authority/protection belongs in this adapter, not worker.
              assert.equal(input.payload.challengeId, "challenge")
              assert.equal(input.payload.code.envelope, "ciphertext")
              events.push("delivered")
            }),
          Codec.decodeJobPayload
        )
      )
      const worker = yield* Worker.make(test.store, {
        catalog: [notification, otp],
        operationResponseBudgetMillis: 100
      })
      yield* drain(consumer()).pipe(Effect.provideService(Worker.JobWorker, worker))
      assert.deepEqual(events, ["registered", "delivered"])
      assert.ok(test.rows.every((row) => row.snapshot.state === "Completed"))
    })
  )
})

it("emits bounded logs, metrics attributes and spans without raw errors or durable secrets", async () => {
  const logs: Array<string> = []
  const spans: Array<Tracer.NativeSpan> = []
  const logger = Logger.make((options) => {
    logs.push(Logger.formatJson.log(options))
  })
  const tracer = Tracer.make({
    span(options) {
      const span = new Tracer.NativeSpan(options)
      spans.push(span)
      return span
    }
  })
  await run(
    Effect.gen(function* () {
      const test = yield* seed()
      const worker = yield* make(test.store, () => Effect.die("RAW_ERROR_SENTINEL"))
      const metrics = yield* drain(consumer(1)).pipe(
        Effect.andThen(Metric.snapshot),
        Effect.provideService(Worker.JobWorker, worker),
        Effect.provide(Logger.layer([logger])),
        Effect.provideService(Tracer.Tracer, tracer),
        Effect.provideService(Metric.MetricRegistry, new Map()),
        Effect.provideService(Metric.CurrentMetricAttributes, {
          "request.id": "AMBIENT_METRIC_SENTINEL"
        })
      )
      const serialized =
        logs.join("\n") +
        inspect(
          { spans, metrics },
          {
            depth: null,
            maxArrayLength: null,
            maxStringLength: null
          }
        )
      for (const secret of [
        "PAYLOAD_SENTINEL",
        "OPERATION_SENTINEL",
        "RAW_ERROR_SENTINEL",
        "AMBIENT_METRIC_SENTINEL",
        test.calls.claims[0]!.leaseToken,
        test.rows[0]!.snapshot.jobId
      ]) {
        assert.equal(serialized.includes(secret), false)
      }
      assert.ok(logs.some((log) => log.includes('"jobs.cause_kind":"defect"')))
      assert.equal(spans.filter((span) => span.name === "effect-jobs.execute").length, 1)
      for (const span of spans) {
        assert.equal(span.status._tag, "Ended")
        assert.deepEqual(span.status.exit, Exit.void)
      }
      const handlerMetrics = metrics.filter(
        (sample) =>
          sample.id === "effect_jobs_operation_total" &&
          sample.attributes?.["jobs.operation"] === "execute"
      )
      assert.equal(handlerMetrics.length, 1)
      const [execution] = handlerMetrics
      assert(execution?.type === "Counter")
      assert.equal(execution.state.count, 1)
      assert.deepEqual(execution.attributes, {
        "jobs.operation": "execute",
        "jobs.phase": "handler",
        "jobs.outcome": "failure",
        "jobs.result": "none",
        "jobs.cause_kind": "defect",
        "jobs.reason_count_bucket": "1"
      })
      const allowed = new Set([
        "jobs.operation",
        "jobs.phase",
        "jobs.outcome",
        "jobs.result",
        "jobs.requested",
        "jobs.attempt_phase",
        "jobs.cause_kind",
        "jobs.reason_count_bucket"
      ])
      assert.ok(
        spans
          .flatMap((span) => [...span.attributes.keys()])
          .every((key) => allowed.has(key))
      )
    })
  )
})

it("allocates a fresh original claim token on each execution of a reused Effect", async () => {
  await run(
    Effect.gen(function* () {
      const test = harness()
      const worker = yield* make(test.store)
      const claim = worker[WorkerCapability].claim(queue.name)
      yield* claim
      yield* claim
      assert.equal(test.calls.claims.length, 2)
      assert.notEqual(test.calls.claims[0]!.leaseToken, test.calls.claims[1]!.leaseToken)
    })
  )
})

for (const phase of ["claim", "recovery", "finalize"] as const) {
  it(`never replays a typed ${phase} provider failure as an unconfirmed write`, async () => {
    await run(
      Effect.gen(function* () {
        const test = yield* seed()
        let failures = 0
        const failed = Effect.sync(() => {
          failures++
        }).pipe(Effect.andThen(Effect.fail("RAW_PROVIDER_SENTINEL")))
        const worker = yield* make<unknown>({
          ...test.store,
          ...(phase === "claim" ? { claim: () => failed } : {}),
          ...(phase === "recovery" ? { recoverExpired: () => failed } : {}),
          ...(phase === "finalize" ? { finalize: () => failed } : {})
        })
        const result = yield* drain(consumer(1)).pipe(
          Effect.provideService(Worker.JobWorker, worker)
        )
        assert.equal(failures, 1)
        assert.equal(test.calls.claimReconciliations.length, 0)
        assert.equal(test.calls.finalizationReconciliations.length, 0)
        assert.equal(result._tag, phase === "finalize" ? "MoreWork" : "Backoff")
      })
    )
  })
}

for (const phase of ["claim", "recovery"] as const) {
  const defect = Cause.die("RAW_DEFECT_SENTINEL")
  it.each([
    { source: "a defect", cause: defect, expected: "Backoff" },
    {
      source: "a defect mixed with interruption",
      cause: Cause.combine(defect, Cause.interrupt()),
      expected: "Backoff"
    },
    { source: "interruption only", cause: Cause.interrupt(), expected: "interrupt" }
  ] as const)(
    `reports infrastructure ${phase} with $source as $expected`,
    async (scenario) => {
      await run(
        Effect.gen(function* () {
          const test = harness()
          const fail = () => Effect.failCause(scenario.cause)
          const worker = yield* make({
            ...test.store,
            ...(phase === "claim" ? { claim: fail } : { recoverExpired: fail })
          })
          const exit = yield* drain(consumer()).pipe(
            Effect.provideService(Worker.JobWorker, worker),
            Effect.exit
          )
          if (scenario.expected === "interrupt") {
            assert(Exit.isFailure(exit))
            assert(Cause.hasInterruptsOnly(exit.cause))
            return
          }
          assert(Exit.isSuccess(exit))
          assert.deepEqual(exit.value, {
            _tag: "Backoff",
            phase,
            claimed: 0,
            recovered: 0
          })
        })
      )
    }
  )
}

it("keeps one attempt deadline across handler, write and reconciliation", async () => {
  await run(
    Effect.gen(function* () {
      const test = yield* seed(
        1,
        yield* Policy.make({ attemptTimeout: Duration.millis(250) })
      )
      let writes = 0
      let reconciles = 0
      const worker = yield* make(
        {
          ...test.store,
          finalize: () =>
            Effect.sync(() => {
              writes++
            }).pipe(Effect.andThen(Effect.never)),
          reconcileFinalization: () =>
            Effect.sync(() => {
              reconciles++
            }).pipe(Effect.andThen(Effect.never))
        },
        () => Effect.sleep(200)
      )
      const fiber = yield* drain(consumer(1)).pipe(
        Effect.provideService(Worker.JobWorker, worker),
        Effect.forkChild
      )
      yield* Effect.yieldNow
      yield* TestClock.adjust(249)
      assert.equal(writes, 1)
      assert.equal(reconciles, 0)
      assert.equal(fiber.pollUnsafe(), undefined)
      yield* TestClock.adjust(1)
      assert.deepEqual(
        fiber.pollUnsafe(),
        Exit.succeed({ _tag: "MoreWork", claimed: 1, recovered: 0 })
      )
      assert.equal(test.rows[0]!.snapshot.state, "Active")
      yield* TestClock.adjust(500)
      assert.equal(writes, 1)
      assert.equal(reconciles, 0)
    })
  )
})

it("leaves malformed durable ownership/snapshot Active without handler or guessed budget writes", async () => {
  await run(
    Effect.gen(function* () {
      const test = yield* seed()
      let executed = 0
      const worker = yield* make(
        {
          ...test.store,
          claim: (request) =>
            test.store.claim(request).pipe(
              Effect.map((result) =>
                result._tag === "Claimed"
                  ? ClaimResult.Claimed({
                      claim: {
                        ...result.claim,
                        snapshot: {
                          ...result.claim.snapshot,
                          policy: { ...policy, attemptTimeoutMillis: 0 }
                        }
                      }
                    })
                  : result
              )
            )
        },
        () =>
          Effect.sync(() => {
            executed++
          })
      )
      yield* drain(consumer(1)).pipe(Effect.provideService(Worker.JobWorker, worker))
      assert.equal(executed, 0)
      assert.equal(test.calls.finalizations.length, 0)
      assert.equal(test.calls.releases, 0)
    })
  )
})

it("never adopts a reconciliation belonging to a different token", async () => {
  await run(
    Effect.gen(function* () {
      const test = yield* seed()
      const worker = yield* make({
        ...test.store,
        claim: (request) =>
          test.store.claim(request).pipe(Effect.as(ClaimResult.Unknown())),
        reconcileClaim: (token) =>
          test.store.reconcileClaim(token).pipe(
            Effect.map((result) =>
              result._tag === "Owned"
                ? ClaimReconciliation.Owned({
                    claim: {
                      ...result.claim,
                      ownership: { ...result.claim.ownership, leaseToken: "deadbeef" }
                    }
                  })
                : result
            )
          )
      })
      const result = yield* drain(consumer()).pipe(
        Effect.provideService(Worker.JobWorker, worker)
      )
      assert.equal(result._tag, "Backoff")
      assert.equal(test.calls.releases, 0)
      assert.equal(test.calls.finalizations.length, 0)
    })
  )
})

it("does not finalize a store-returned unsupported artifact even if that handler is installed", async () => {
  await run(
    Effect.gen(function* () {
      const test = yield* seed()
      const prepared = test.rows[0]!.prepared as PreparedJob
      const unsupported = {
        ...prepared,
        catalog: { queue: queue.name, name: definition.name, version: 2 }
      }
      const registry = yield* JobRegistry
      const invocations: string[] = []
      yield* registry.install({
        catalog: unsupported.catalog,
        execute: () =>
          Effect.sync(() => {
            invocations.push("unsupported")
          }).pipe(Effect.andThen(Effect.die("must not dispatch")))
      })
      const worker = yield* make(
        {
          ...test.store,
          claim: (request) =>
            test.store.claim(request).pipe(
              Effect.map((result) => {
                assert.equal(result._tag, "Claimed")
                return ClaimResult.Claimed({
                  claim: { ...result.claim, prepared: unsupported }
                })
              })
            )
        },
        () =>
          Effect.sync(() => {
            invocations.push("supported")
          })
      )
      const result = yield* drain(consumer(1)).pipe(
        Effect.provideService(Worker.JobWorker, worker)
      )
      assert.deepEqual(result, { _tag: "MoreWork", claimed: 1, recovered: 0 })
      assert.deepEqual(
        test.calls.claims.map((request) => request.supportedCatalog),
        [[definition.catalog]]
      )
      assert.deepEqual(invocations, [])
      assert.equal(test.rows[0]!.snapshot.state, "Active")
      assert.equal(test.rows[0]!.snapshot.finalizedAttempts, 0)
      assert.equal(test.calls.finalizations.length, 0)
      assert.equal(test.calls.releases, 0)
    })
  )
})

it("guarded internal dispatch cannot execute or release ownership twice", async () => {
  await run(
    Effect.gen(function* () {
      const test = yield* seed(2)
      let handlers = 0
      const worker = yield* make(test.store, () =>
        Effect.sync(() => {
          handlers++
        })
      )
      const first = yield* worker[WorkerCapability].claim(queue.name)
      assert.equal(first._tag, "Started")
      if (first._tag === "Started") {
        yield* first.release
        yield* first.release
        yield* first.execution
      }
      assert.equal(test.calls.releases, 1)
      assert.equal(handlers, 0)
      const second = yield* worker[WorkerCapability].claim(queue.name)
      if (second._tag === "Started") {
        yield* second.execution
        yield* second.execution
        yield* second.release
      }
      assert.equal(test.calls.releases, 1)
      assert.equal(test.calls.finalizations.length, 1)
      assert.equal(handlers, 1)
    })
  )
})

it("recovery repeats nextFinalizationNumber but consumes only the independent stalled budget", async () => {
  await run(
    Effect.gen(function* () {
      const test = yield* seed()
      const attempts: Array<number> = []
      const worker = yield* make(test.store, (input) =>
        Effect.sync(() => {
          attempts.push(input.context.nextFinalizationNumber)
        }).pipe(Effect.andThen(Effect.fail(JobFailures.OutcomeUnknown())))
      )
      const once = drain(consumer(1)).pipe(
        Effect.provideService(Worker.JobWorker, worker)
      )
      yield* once
      yield* TestClock.adjust(90_000)
      yield* once
      assert.deepEqual(attempts, [1, 1])
      assert.equal(test.rows[0]!.snapshot.finalizedAttempts, 0)
      assert.equal(test.rows[0]!.snapshot.stalledCount, 1)
      yield* TestClock.adjust(90_000)
      yield* once
      assert.deepEqual(attempts, [1, 1])
      assert.equal(test.rows[0]!.snapshot.state, "Dead")
      assert.equal(test.rows[0]!.snapshot.stalledCount, 2)
    })
  )
})

for (const boundary of ["validation", "handler", "finalization"] as const) {
  it(`reports owning deadline and actual invocation at ${boundary}`, async () => {
    const spans: Tracer.NativeSpan[] = []
    const tracer = Tracer.make({
      span(options) {
        const span = new Tracer.NativeSpan(options)
        spans.push(span)
        return span
      }
    })
    await run(
      Effect.gen(function* () {
        const test = yield* seed(
          1,
          yield* Policy.make({ attemptTimeout: Duration.millis(50) })
        )
        const entered = yield* Deferred.make<void>()
        const hang = Deferred.succeed(entered, undefined).pipe(
          Effect.andThen(Effect.never)
        )
        let invoked = 0
        yield* Layer.build(
          definition.handlerLayer(
            () =>
              Effect.sync(() => {
                invoked++
              }).pipe(Effect.andThen(boundary === "handler" ? hang : Effect.void)),
            boundary === "validation" ? () => hang : Codec.decodeJobPayload
          )
        )
        const worker = yield* Worker.make(
          {
            ...test.store,
            ...(boundary === "finalization" ? { finalize: () => hang } : {})
          },
          { catalog: [definition], operationResponseBudgetMillis: 100 }
        )
        const fiber = yield* drain(consumer(1)).pipe(
          Effect.provideService(Worker.JobWorker, worker),
          Effect.forkChild
        )
        yield* Deferred.await(entered)
        yield* TestClock.adjust(49)
        assert.equal(fiber.pollUnsafe(), undefined)
        yield* TestClock.adjust(1)
        assert.deepEqual(
          fiber.pollUnsafe(),
          Exit.succeed({ _tag: "MoreWork", claimed: 1, recovered: 0 })
        )
        assert.equal(invoked, boundary === "validation" ? 0 : 1)
        assert.equal(
          spans.filter((span) => span.name === "effect-jobs.invoke").length,
          invoked
        )
        const attempt = spans.find((span) => span.name === "effect-jobs.attempt")!
        assert.equal(attempt.attributes.get("jobs.outcome"), "timeout")
        assert.equal(
          attempt.attributes.get("jobs.attempt_phase"),
          boundary === "finalization" ? "finalization" : "decode-and-handler"
        )
        assert.equal(test.rows[0]!.snapshot.state, "Active")
      }).pipe(Effect.withTracer(tracer))
    )
  })
}
