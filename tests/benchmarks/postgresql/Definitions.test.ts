import assert from "node:assert/strict"
import { Duration, Effect, Layer, ManagedRuntime, Schema } from "effect"
import { EnqueueResult, type PreparedJob } from "effect-jobs/JobContract"
import { JobEnqueue } from "effect-jobs/JobEnqueue"
import * as Group from "effect-jobs/JobGroup"
import { JobId } from "effect-jobs/JobId"
import * as Policy from "effect-jobs/JobPolicy"
import * as Storage from "effect-jobs/JobStorage"
import * as Store from "effect-jobs/JobStore"
import * as Worker from "effect-jobs/JobWorker"
import { test } from "vitest"
import * as Definitions from "./Definitions.ts"
import { parseOptions } from "./Support.ts"

const options = parseOptions(["--smoke"])

test("lazy soak setup shares queue-independent contracts and preserves producer routing", async () => {
  const program = Definitions.make(options)
  assert.equal(Effect.isEffect(program), true)
  const setup = await Effect.runPromise(program)

  assert.deepEqual(
    setup.queues.map((queue) => queue.name),
    ["soak.q0", "soak.q1"]
  )

  assert.deepEqual(
    setup.definitions.map((job) => job.name),
    ["soak.kind0", "soak.kind1"]
  )

  assert.equal(Object.keys(setup.group.definitions).length, options.kindsPerQueue)
  assert.equal(setup.routes.length, 4)
  const prepared: PreparedJob[] = []
  const jobId = Schema.decodeSync(JobId)("synthetic-soak")

  const producerService = JobEnqueue.of({
    enqueue: () => Effect.die("Unexpected joined enqueue"),
    enqueueStandalone: (prepare) =>
      Effect.map(prepare, (job) => {
        prepared.push(job)

        return EnqueueResult.Inserted({ jobId })
      })
  })

  for (const operation of ["soak.load", "soak.history"] as const) {
    for (const [index, producer] of setup.producers[operation].entries()) {
      const route = setup.routes[index]
      assert(route)
      assert.equal(producer.slots.work.job.payload, route.definition.payload)

      await Effect.runPromise(
        producer
          .enqueueStandalone({
            operationId: String(index),
            slot: "work",
            payload: { data: "synthetic" },
            policy: setup.churnPolicy
          })
          .pipe(Effect.provideService(JobEnqueue, producerService))
      )

      const job = prepared.at(-1)
      assert(job)

      assert.deepEqual(job.catalog, {
        queue: route.queue.name,
        name: route.definition.name,
        version: 1
      })

      assert.deepEqual(job.producer, {
        operation,
        operationId: String(index),
        slot: "work"
      })

      assert.deepEqual(job.policy, setup.churnPolicy)
    }
  }

  assert.equal(prepared.length, 8)
  assert.deepEqual(setup.churnPolicy.completedRetention, { _tag: "Duration", millis: 2000 })

  assert.deepEqual(Policy.defaultPolicy.completedRetention, {
    _tag: "Duration",
    millis: 90 * 24 * 60 * 60 * 1000
  })

  const fresh = await Effect.runPromise(program)
  assert.notEqual(fresh.group, setup.group)
  assert.notEqual(fresh.producers["soak.load"][0], setup.producers["soak.load"][0])
})

test("catalog-backed soak workers recover only their queue and keep bounded claims", async () => {
  const setup = await Effect.runPromise(Definitions.make(options))
  const recoveries: Array<{ queue: string; limit: number }> = []
  const claims: Store.ClaimRequest[] = []
  const unexpected = () => Effect.die("Unexpected workload storage operation")

  const store: Store.JobStoreService = {
    recoverExpired: (queue, limit) =>
      Effect.sync(() => {
        recoveries.push({ queue, limit })

        return 0
      }),
    claim: (request) =>
      Effect.sync(() => {
        claims.push(request)

        return Store.ClaimResult.Empty()
      }),
    reconcileClaim: unexpected,
    release: unexpected,
    finalize: unexpected,
    reconcileFinalization: unexpected
  }

  const handlers = Group.handlers(setup.group, (initial) =>
    initial.handle("kind0", () => Effect.void).handle("kind1", () => Effect.void)
  )

  const runtime = ManagedRuntime.make(
    Worker.layer(setup.catalog, {
      queues: setup.queues.map((queue) => ({ queue, concurrency: options.concurrency }))
    }).pipe(
      Layer.provide(handlers),
      Layer.provide(Storage.layer({ store, operationResponseBudget: Duration.millis(1000) }))
    )
  )

  try {
    assert.equal(recoveries.length, 0)
    assert.equal(claims.length, 0)

    for (const queue of setup.queues) {
      const result = await runtime.runPromise(Worker.drain(queue, { maxJobs: 20, recoveryLimit: 20 }))
      assert.equal(result._tag, "Idle")
    }

    assert.deepEqual(recoveries, [
      { queue: "soak.q0", limit: 20 },
      { queue: "soak.q1", limit: 20 }
    ])

    assert.deepEqual(new Set(claims.map((request) => request.queue)), new Set(["soak.q0", "soak.q1"]))

    for (const request of claims) {
      assert.deepEqual(
        request.supportedCatalog,
        setup.definitions.map((job) => ({
          queue: request.queue,
          name: job.name,
          version: job.version
        }))
      )
    }
  } finally {
    await runtime.dispose()
  }
})
