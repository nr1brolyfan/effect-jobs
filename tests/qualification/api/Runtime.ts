import assert from "node:assert/strict"
import { Cause, DateTime, Duration, Effect, Exit, Layer, Result, Schema } from "effect"
import * as Codes from "../../../src/FailureCode.js"
import * as Job from "../../../src/Job.js"
import * as JobApi from "../../../src/JobApi.js"
import { EnqueueResult, type PreparedJob } from "../../../src/JobContract.js"
import * as EnqueueModule from "../../../src/JobEnqueue.js"
import { JobFailures } from "../../../src/JobFailure.js"
import * as Group from "../../../src/JobGroup.js"
import { JobId } from "../../../src/JobId.js"
import * as Identity from "../../../src/JobIdentity.js"
import { JobOperators, JobOperatorExpected } from "../../../src/JobOperators.js"
import { decodeJobPayload } from "../../../src/JobPayloadCodec.js"
import * as Policy from "../../../src/JobPolicy.js"
import * as Polling from "../../../src/JobPolling.js"
import * as Producer from "../../../src/JobProducer.js"
import * as Queue from "../../../src/JobQueue.js"
import * as Retry from "../../../src/JobRetryPolicy.js"
import * as Schedule from "../../../src/JobSchedule.js"
import * as Storage from "../../../src/JobStorage.js"
import * as Store from "../../../src/JobStore.js"
import * as Worker from "../../../src/JobWorker.js"
import * as JobsModule from "../../../src/postgresql/PostgreSqlJobs.js"
import { EncryptedDocument, keys, keysLayer } from "../../core/codec/EncryptedFixture.js"

for (const name of [
  "JobRegistry",
  "JobConsumer",
  "JobPlan",
  "JobWorkerRuntime",
  "PollingJobWorker",
  "JobApiBuilder"
]) {
  await assert.rejects(import("effect-jobs/" + name), {
    code: process.versions.bun ? "ERR_MODULE_NOT_FOUND" : "ERR_PACKAGE_PATH_NOT_EXPORTED"
  })
}

const address: Identity.JobAddress<"billing", "receipt", 1> = {
  queue: "billing",
  name: "receipt",
  version: 1
}

assert.deepEqual(Schema.decodeSync(Identity.JobAddress)(address), address)
assert.equal("CatalogIdentity" in Identity, false)
assert.equal("JobBackendError" in EnqueueModule, false)
assert.equal("Backend" in JobsModule, false)

assert.equal(
  new EnqueueModule.JobPersistenceError({ reason: "unqualified-storage", commitKnowledge: "NotCommitted" })
    ._tag,
  "JobPersistenceError"
)

assert.equal(typeof JobOperators.of, "function")
assert(Schema.is(JobOperatorExpected)({ jobId: "fixture", state: "Pending", lifecycleVersion: 0 }))
const code = Codes.define({ boundary: "a".repeat(128) }).boundary
assert.equal(JobFailures.Retry({ code }).code.length, 128)
const utc = DateTime.makeUnsafe(1000)
assert.deepEqual(JobFailures.Retry({ code, retryBefore: utc }), { _tag: "Retry", code, retryBefore: utc })
assert.deepEqual(JobFailures.OutcomeUnknown(), { _tag: "OutcomeUnknown" })
const noRetries = await Effect.runPromise(Policy.make({ retry: Retry.none }))
assert.equal(noRetries.maxFinalizedAttempts, 1)
assert.deepEqual(noRetries.retrySchedule, Policy.defaultPolicy.retrySchedule)
assert(Result.isFailure(Codes.parse("a".repeat(129))))
assert(Object.isFrozen(Policy.defaultPolicy.retrySchedule))

const retry = Retry.exponential(Duration.seconds(1)).pipe(
  Retry.capped(Duration.minutes(1)),
  Retry.jittered(),
  Retry.maxFinalizedAttempts(5)
)

const retryPolicy = await Effect.runPromise(Policy.make({ retry }))
assert.equal(retryPolicy.maxFinalizedAttempts, 5)
assert.equal(retryPolicy.retrySchedule._tag, "BackoffV1")
assert.equal(retryPolicy.retrySchedule.jitter, "ProportionalV1")
const policyJson = Schema.fromJsonString(Policy.PersistedJobPolicy)
assert.deepEqual(Schema.decodeSync(policyJson)(Schema.encodeSync(policyJson)(retryPolicy)), retryPolicy)
const invalidRetry = Retry.exponential(Duration.seconds(1), { factor: 0 })
const invalidExit = await Effect.runPromiseExit(Policy.make({ retry: invalidRetry }))
assert(Exit.isFailure(invalidExit))
assert.equal(invalidExit.cause.reasons.length, 1)
const invalidReason = invalidExit.cause.reasons[0]
assert(invalidReason && Cause.isFailReason(invalidReason))
assert(invalidReason.error instanceof Policy.JobPolicyConfigurationError)
assert.equal(invalidReason.error.field, "retry.factor")

for (const removed of [{ retryDelay: Duration.seconds(5) }, { maxAttempts: 3 }]) {
  // @ts-expect-error Deliberately pass removed JavaScript options to the installed runtime.
  const exit = await Effect.runPromiseExit(Policy.make(removed))
  assert(Exit.isFailure(exit))
  assert.equal(exit.cause.reasons.length, 1)
  const reason = exit.cause.reasons[0]
  assert(reason && Cause.isFailReason(reason))
  assert(reason.error instanceof Policy.JobPolicyConfigurationError)
  assert.equal(reason.error.field, "options")
}

const queue = Effect.runSync(Queue.make("billing"))

const definition = Effect.runSync(
  Job.make({
    name: "receipt",
    payload: Schema.Struct({ invoiceId: Schema.String, document: EncryptedDocument })
  })
)

const producer = Effect.runSync(
  Producer.make("billing.issue").pipe(Producer.withSlot("receipt", definition, { queue }))
)

assert.equal(Object.keys(Effect.runSync(Producer.make("empty.operation")).slots).length, 0)
assert.equal(producer.operation, "billing.issue")

// @ts-expect-error Removed object-form declarations must also fail at runtime.
assert.throws(() => Effect.runSync(Producer.make({ operation: "removed", slots: {} })), {
  _tag: "JobDeclarationError"
})

const dynamicSlot: string = "receipt"

assert.throws(
  () =>
    Effect.runSync(
      Effect.succeed(producer).pipe(Producer.withSlot(dynamicSlot as "runtime-only", definition, { queue }))
    ),
  { _tag: "JobDeclarationError" }
)

assert.equal("replaceSlot" in Producer, false)
assert.equal("build" in producer, false)
const catalog = { queue: queue.name, name: definition.name, version: definition.version }
assert.equal(definition.version, 1)

const input = {
  operationId: "id",
  slot: "receipt" as const,
  payload: { invoiceId: "public", document: { recipient: "PRIVATE fixture", total: 12n } }
}

const prepared: PreparedJob[] = []

const enqueueService = EnqueueModule.JobEnqueue.of({
  enqueue: (prepare) =>
    prepare.pipe(
      Effect.map((value) => {
        prepared.push(value)

        return EnqueueResult.Inserted({ jobId: JobId.make("fixture-job") })
      })
    ),
  enqueueStandalone: () => Effect.die("fake enqueueService does not qualify transactions")
})

const provideEnqueue = Effect.provideService(EnqueueModule.JobEnqueue, enqueueService)

for (const active of ["one", "one", "two"]) {
  await Effect.runPromise(
    producer.enqueue(input).pipe(provideEnqueue, Effect.provide(keysLayer(keys(active))))
  )
}

const [original, repeated, rotated] = prepared
assert(original && repeated && rotated)
assert.notDeepEqual(original.encoded.payloadBytes, repeated.encoded.payloadBytes)
assert.deepEqual(original.encoded.semanticProjectionBytes, repeated.encoded.semanticProjectionBytes)
assert.deepEqual(original.encoded.semanticProjectionBytes, rotated.encoded.semanticProjectionBytes)
assert(!new TextDecoder().decode(original.encoded.payloadBytes).includes("PRIVATE"))

assert.deepEqual(
  await Effect.runPromise(
    decodeJobPayload(definition.payload, original.encoded).pipe(Effect.provide(keysLayer(keys("two"))))
  ),
  input.payload
)

const priority = Effect.runSync(Queue.make("billing-priority"))

const selectable = Effect.runSync(
  Producer.make(producer.operation).pipe(
    Producer.withSlot("receipt", definition, { queues: [queue, priority] })
  )
)

const overridePolicy = { ...Policy.defaultPolicy, maxFinalizedAttempts: 7 }

await Effect.runPromise(
  selectable
    .enqueue({ ...input, queue: priority.name, policy: overridePolicy, availableAt: utc })
    .pipe(provideEnqueue, Effect.provide(keysLayer(keys())))
)

const selected = prepared[3]
assert(selected)
assert.equal(selected.catalog.queue, priority.name)
assert.equal(selected.policy.maxFinalizedAttempts, 7)
assert.equal(selected.availableAt, 1000)
assert.equal(selected.producer.slot, input.slot)
assert.equal(producer.slots.receipt.queue.name, queue.name)

for (const invalid of [
  { queue: queue.name },
  { queue: undefined },
  { queue },
  { queue: { name: "INVALID/queue" } },
  { policy: { ...overridePolicy, maxFinalizedAttempts: 0 } }
]) {
  const invalidInput = { ...input, ...invalid }
  // @ts-expect-error Exercise invalid queue and policy options as a JavaScript consumer.
  const attempt = producer.enqueue(invalidInput)
  const result = await Effect.runPromiseExit(attempt.pipe(provideEnqueue, Effect.provide(keysLayer(keys()))))
  assert(Exit.isFailure(result))
  assert.equal(result.cause.reasons[0]?._tag, "Fail")
}

assert.equal(prepared.length, 4)
let calls = 0
const group = Effect.runSync(Group.make("installed-receipts", { receipt: definition }))

const handler = Group.handlers(group, (handlers) =>
  handlers.handle("receipt", (input) =>
    Effect.sync(() => {
      assert.equal(input.payload.document.total, 12n)
      calls++
    })
  )
).pipe(Layer.provide(keysLayer(keys())))

await Effect.runPromise(
  Effect.gen(function* () {
    const handlers = yield* group.handlers

    const context = {
      jobId: JobId.make("fixture-job"),
      catalog,
      producer: original.producer,
      nextFinalizationNumber: 1
    }

    yield* handlers.receipt(original.encoded, context)
    const bad = { ...original.encoded, payloadBytes: new TextEncoder().encode("{}") }
    yield* Effect.flip(handlers.receipt(bad, context))
  }).pipe(Effect.provide(handler))
)

assert.equal(calls, 1)
let claims = 0

const storageLayer = Storage.layer({
  operationResponseBudget: Duration.millis(100),
  store: {
    claim: () =>
      Effect.sync(() => {
        claims++

        return Store.ClaimResult.Empty()
      }),
    reconcileClaim: () => Effect.succeed(Store.ClaimReconciliation.Unknown()),
    release: () => Effect.succeed(Store.FinalizationResult.Unknown()),
    finalize: () => Effect.succeed(Store.FinalizationResult.Unknown()),
    reconcileFinalization: () => Effect.succeed(Store.FinalizationReconciliation.Unknown()),
    recoverExpired: () => Effect.succeed(0)
  }
})

const catalogWithHandlers = Effect.runSync(JobApi.make(group.name).pipe(JobApi.addGroup(group)))
const picked = Effect.runSync(JobApi.pick(catalogWithHandlers, ["installed-receipts"]))
assert.strictEqual(picked.groups["installed-receipts"].handlers, group.handlers)

const workerLayer = Worker.layer(picked, { queues: [{ queue }] }).pipe(
  Layer.provide(Layer.mergeAll(handler, storageLayer))
)

assert.equal(claims, 0)

assert.deepEqual(await Effect.runPromise(Worker.drain(queue).pipe(Effect.provide(workerLayer))), {
  _tag: "Idle",
  claimed: 0,
  recovered: 0
})

assert.equal(claims, 1)

await Effect.runPromise(
  Effect.scoped(
    Effect.gen(function* () {
      yield* Layer.build(
        Polling.layer([queue], {
          maxJobs: 1,
          idlePoll: Duration.seconds(1),
          shutdownGrace: Duration.zero,
          recoveryRetryInterval: Duration.seconds(30)
        }).pipe(Layer.provide(workerLayer))
      )

      yield* Effect.yieldNow
    })
  )
)

assert.equal(claims, 2)

const scheduleLayer = Schedule.layer({
  read: (request) =>
    Effect.sync(() => {
      assert.equal(request.queue, queue.name)
      assert.deepEqual(request.supportedCatalog, [catalog])
      assert.equal(request.limit, 100)

      return { observedAt: 1000, nextAvailableAt: 1200, nextRecoveryAt: null, saturated: false }
    })
})

assert.deepEqual(
  await Effect.runPromise(Schedule.observe(group, queue).pipe(Effect.provide(scheduleLayer))),
  { observedAt: 1000, nextAvailableAt: 1200, nextRecoveryAt: null, saturated: false }
)

const missing = await Effect.runPromiseExit(
  Effect.void.pipe(Effect.provide(keysLayer({ ...keys(), active: "missing" })))
)

assert.equal(missing._tag, "Failure")

console.log(
  "Installed new API literals/brands/defaults, local AES-GCM/HMAC service rotation and handler boundary PASS"
)
