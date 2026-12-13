// @effect-diagnostics unstableApiUsage:off
import assert from "node:assert/strict"
import { Cause, Effect, Exit, Layer, Logger, References, Schema } from "effect"
import { JobId } from "effect-jobs/JobId"
import { encodeJobPayload } from "effect-jobs/JobPayloadCodec"
import { HttpServerRequest, HttpServerResponse } from "effect/http"
import {
  admitDevelopment,
  decodeRequest,
  definitions,
  Definitions,
  DefinitionsLayer,
  Handlers,
  InvoiceDelivery
} from "../src/Domain.js"
import { handleIssue } from "../src/Issue.js"
import { nextDelay, repairMillis } from "../src/Wake.js"
const idle = { _tag: "Idle", claimed: 0, recovered: 0 } as const

const empty = {
  observedAt: 500000,
  nextAvailableAt: null,
  nextRecoveryAt: null,
  saturated: false
}

assert.equal(nextDelay(idle, empty), repairMillis)
assert.equal(nextDelay(idle, { ...empty, saturated: true }), 5000)
assert.equal(nextDelay(idle, { ...empty, saturated: true, nextAvailableAt: 502000 }), 2000)
assert.equal(nextDelay(idle, { ...empty, saturated: true, nextRecoveryAt: 503000 }), 3000)
assert.equal(nextDelay(idle, { ...empty, nextAvailableAt: 499999 }), 1000)
assert.equal(nextDelay(idle, { ...empty, nextRecoveryAt: 505000 }), 5000)
assert.equal(nextDelay(idle, { ...empty, nextAvailableAt: 900000 }), repairMillis)
assert.equal(nextDelay({ _tag: "MoreWork", claimed: 4, recovered: 4 }, empty), 1000)

assert.equal(
  nextDelay(
    { _tag: "Backoff", phase: "claim", claimed: 0, recovered: 0 },
    { ...empty, saturated: true, nextAvailableAt: 499999 }
  ),
  repairMillis
)

assert.equal(await Effect.runPromise(admitDevelopment("Bearer development-alice")), "tenant-a")

assert(
  Exit.isFailure(
    await Effect.runPromiseExit(
      decodeRequest({ tenantId: "tenant-b", invoiceId: "invoice-b", requestId: "one" })
    )
  )
)

assert(Effect.isEffect(definitions))
let deliveryCalls = 0

await Effect.runPromise(
  Effect.gen(function* () {
    const first = yield* Definitions
    const second = yield* Definitions
    assert.equal(first, second)
    assert.equal(first.DeliverInvoice.name, "invoice.deliver")
    assert(Object.isFrozen(first.DeliverInvoice))
    assert.equal(first.IssueInvoice.slots.deliver.job.name, first.DeliverInvoice.name)
    assert.equal(first.IssueInvoice.slots.deliver.queue.name, "billing")
    assert.deepEqual(first.BillingJobs.definitions.deliver, first.DeliverInvoice)
    const handlers = yield* first.BillingJobs.handlers

    const encoded = yield* encodeJobPayload(first.DeliverInvoice.payload, {
      tenantId: "tenant-a",
      invoiceId: "invoice-a"
    })

    yield* handlers.deliver(encoded, {
      jobId: yield* Schema.decodeEffect(JobId)("policy-handler"),
      catalog: { queue: "billing", name: first.DeliverInvoice.name, version: 1 },
      producer: {
        operation: first.IssueInvoice.operation,
        operationId: "tenant-a/request-a",
        slot: "deliver"
      },
      nextFinalizationNumber: 1
    })
  }).pipe(
    Effect.provide(Handlers),
    Effect.provide(
      Layer.succeed(InvoiceDelivery, {
        deliver: (tenantId, invoiceId, idempotencyKey) =>
          Effect.sync(() => {
            assert.equal(tenantId, "tenant-a")
            assert.equal(invoiceId, "invoice-a")
            assert.equal(idempotencyKey, "policy-handler")
            deliveryCalls++
          })
      })
    ),
    Effect.provide(DefinitionsLayer)
  )
)

assert.equal(deliveryCalls, 1)
const freshA = await Effect.runPromise(definitions)
const freshB = await Effect.runPromise(definitions)
assert.notEqual(freshA.DeliverInvoice, freshB.DeliverInvoice)
assert.notEqual(freshA.IssueInvoice, freshB.IssueInvoice)

console.log(
  "lazy shared definitions, complete handler, database-relative delay, saturation/null/Idle repair and tenant boundary PASS"
)

const privateDetail = "synthetic-private-diagnostic"

for (const test of [
  {
    mode: "prearm",
    commit: "not-committed",
    wake: "not-attempted",
    status: 503,
    phase: "prearm",
    outcome: "response-prepared",
    calls: ["prearm"]
  },
  {
    mode: "stage",
    commit: "not-committed",
    wake: "not-attempted",
    status: 503,
    phase: "issue",
    outcome: "response-prepared",
    calls: ["prearm", "issue"]
  },
  {
    mode: "commit",
    commit: "unconfirmed",
    wake: "not-attempted",
    status: 503,
    phase: "issue",
    outcome: "response-prepared",
    calls: ["prearm", "issue", "release"]
  },
  {
    mode: "cleanup",
    commit: "acknowledged",
    wake: "not-attempted",
    status: "no-response",
    phase: "issue",
    outcome: "failed",
    calls: ["prearm", "issue", "release"]
  },
  {
    mode: "wake",
    commit: "acknowledged",
    wake: "unconfirmed",
    status: 200,
    phase: "response",
    outcome: "response-prepared",
    calls: ["prearm", "issue", "release", "wake"]
  },
  {
    mode: "interrupt",
    commit: "acknowledged",
    wake: "unconfirmed",
    status: "no-response",
    phase: "wake",
    outcome: "interrupted",
    calls: ["prearm", "issue", "release", "wake"]
  },
  {
    mode: "success",
    commit: "acknowledged",
    wake: "acknowledged",
    status: 200,
    phase: "response",
    outcome: "response-prepared",
    calls: ["prearm", "issue", "release", "wake"]
  }
]) {
  const calls: Array<string> = []
  const captured: Array<unknown> = []

  const issue = handleIssue(
    () => ({
      prearm: () =>
        Effect.gen(function* () {
          calls.push("prearm")

          if (test.mode === "prearm") {
            return yield* Effect.fail(privateDetail)
          }
        }),
      wake: () =>
        Effect.gen(function* () {
          calls.push("wake")

          if (test.mode === "wake") {
            return yield* Effect.fail(privateDetail)
          }

          if (test.mode === "interrupt") {
            return yield* Effect.interrupt
          }
        })
    }),
    (tenantId, input, reportCommit) =>
      Effect.gen(function* () {
        assert.equal(tenantId, "tenant-a")
        assert.equal(input.requestId, privateDetail)
        calls.push("issue")

        if (test.mode === "stage") {
          return yield* Effect.fail(privateDetail)
        }

        yield* Effect.addFinalizer(() =>
          Effect.gen(function* () {
            calls.push("release")

            if (test.mode === "cleanup") {
              return yield* Effect.die(privateDetail)
            }
          })
        )

        reportCommit("unconfirmed")

        if (test.mode === "commit") {
          return yield* Effect.fail(privateDetail)
        }

        reportCommit("acknowledged")

        return { jobId: privateDetail }
      })
  )

  const result = await Effect.runPromiseExit(
    issue.pipe(
      Effect.provideService(
        HttpServerRequest.HttpServerRequest,
        HttpServerRequest.fromWeb(
          new Request("https://example.invalid/issue", {
            method: "POST",
            headers: { authorization: "Bearer development-alice" },
            body: JSON.stringify({ invoiceId: "invoice-a", requestId: privateDetail })
          })
        )
      ),
      Effect.annotateLogs({ requestId: privateDetail }),
      Effect.provide(
        Logger.layer([
          Logger.make((options) => {
            captured.push({
              message: options.message,
              annotations: options.fiber.getRef(References.CurrentLogAnnotations),
              reasons: options.cause.reasons
            })
          })
        ])
      )
    )
  )

  assert.deepEqual(calls, test.calls, test.mode)

  assert.deepEqual(
    captured,
    [
      {
        message: ["billing issue completed"],
        annotations: {
          phase: test.phase,
          commit: test.commit,
          wake: test.wake,
          status: test.status,
          outcome: test.outcome
        },
        reasons: []
      }
    ],
    test.mode
  )

  if (Exit.isSuccess(result)) {
    const response = HttpServerResponse.toWeb(result.value)
    assert.equal(response.status, test.status)
    assert.equal(await response.text(), test.status === 200 ? JSON.stringify({ jobId: privateDetail }) : "")
  } else {
    assert.equal(test.status, "no-response")
    const [reason] = result.cause.reasons
    assert.equal(result.cause.reasons.length, 1)
    assert(reason)

    assert(
      test.mode === "interrupt"
        ? Cause.isInterruptReason(reason)
        : Cause.isDieReason(reason) && reason.defect === privateDetail
    )
  }
}

console.log("billing HTTP completion, commit knowledge, degraded wake and diagnostic redaction PASS")
