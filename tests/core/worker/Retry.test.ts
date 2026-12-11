import assert from "node:assert/strict"
import { Duration, Effect, Layer, Random, Schema } from "effect"
import { TestClock } from "effect/testing"
import { it, vi } from "vitest"
import * as Job from "../definitions/ProtocolJob.js"
import * as Queue from "../../../src/JobQueue.js"
import * as Policy from "../../../src/JobPolicy.js"
import * as Retry from "../../../src/JobRetryPolicy.js"
import * as Codec from "../../../src/JobPayloadCodec.js"
import * as Codes from "../../../src/FailureCode.js"
import * as Registry from "../definitions/ProtocolRegistry.js"
import * as Worker from "./ProtocolWorker.js"
import * as Consumer from "../definitions/ProtocolConsumer.js"
import * as Runtime from "./ProtocolWorker.js"
import { JobFailures } from "../../../src/JobFailure.js"
import { FinalizationResult } from "../../../src/JobStore.js"
import type { FinalizationRequest } from "../../../src/JobStore.js"
import { harness } from "./Harness.js"

const queue = Effect.runSync(Queue.make("jitter-test"))
const definition = Effect.runSync(
  Job.make({ queue, name: "send", payload: Schema.String })
)
const code = Codes.define({ busy: "busy" }).busy

it.each([
  { loss: "before-commit", jitter: "ProportionalV1" },
  { loss: "after-commit", jitter: "ProportionalV1" },
  { loss: "before-commit", jitter: "Full" },
  { loss: "after-commit", jitter: "Full" }
] as const)("samples $jitter once after response loss $loss", async (scenario) => {
  const sample = 0.4
  const nextDoubleUnsafe = vi.fn(() => sample)
  await Effect.runPromise(
    Effect.gen(function* () {
      const built = yield* Policy.make({
        retry: Retry.exponential(Duration.seconds(1)).pipe(
          Retry.jittered(),
          Retry.maxFinalizedAttempts(5)
        )
      })
      // Full is a previously stored format, not a new builder option.
      const policy = yield* Schema.decodeUnknownEffect(Policy.PersistedJobPolicy)({
        ...Schema.encodeSync(Policy.PersistedJobPolicy)(built),
        retrySchedule: { ...built.retrySchedule, jitter: scenario.jitter }
      })
      const test = harness([
        {
          catalog: definition.catalog,
          producer: { operation: "test", operationId: "one", slot: "send" },
          policy,
          encoded: yield* Codec.encodeJobPayload(Schema.String, "fixture")
        }
      ])
      const requests: Array<FinalizationRequest> = []
      const store = {
        ...test.store,
        finalize: (request: FinalizationRequest) => {
          requests.push(request)
          if (requests.length !== 1) {
            return test.store.finalize(request)
          }
          return scenario.loss === "before-commit"
            ? Effect.succeed(FinalizationResult.Unknown())
            : test.store.finalize(request).pipe(Effect.as(FinalizationResult.Unknown()))
        }
      }
      let handlerCalls = 0
      yield* Layer.build(
        definition.handlerLayer(
          () =>
            Effect.sync(() => {
              handlerCalls++
            }).pipe(Effect.andThen(Effect.fail(JobFailures.Retry({ code })))),
          Codec.decodeJobPayload
        )
      )
      const worker = yield* Worker.make(store, {
        catalog: [definition],
        operationResponseBudgetMillis: 100
      })
      const consumer = yield* Consumer.make(queue, {
        localConcurrency: 1,
        claimLimitPerRun: 1,
        recoveryLimitPerRun: 1
      })
      yield* Runtime.drain(consumer).pipe(Effect.provideService(Worker.JobWorker, worker))
      assert.equal(handlerCalls, 1)
      assert.equal(requests.length, scenario.loss === "before-commit" ? 2 : 1)
      if (requests.length === 2) {
        assert.equal(requests[0], requests[1])
      }
      assert.equal(requests[0], test.calls.finalizationReconciliations[0])
      const command = requests[0]!.finalization
      assert(command._tag === "Retry")
      assert.equal(command.jitterSample, sample)
      const row = test.rows[0]!.snapshot
      assert.equal(row.state, "RetryScheduled")
      assert.equal(
        row.availableAt - row.updatedAt,
        scenario.jitter === "Full"
          ? Math.floor(sample * 1001)
          : 800 + Math.floor(sample * 401)
      )
      assert.equal(row.finalizedAttempts, 1)
    }).pipe(
      Effect.provide(Layer.merge(Registry.layer, TestClock.layer())),
      Effect.provideService(Random.Random, {
        nextDoubleUnsafe,
        nextIntUnsafe: () => assert.fail("retry jitter must draw a double")
      }),
      Effect.scoped
    )
  )
  assert.equal(nextDoubleUnsafe.mock.calls.length, 1)
})
