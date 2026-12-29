import { sandbox } from "@effect-jobs/playground-contracts/Fixtures"
import { hasRecordedRejection } from "@effect-jobs/playground-contracts/Repairs"
import { reasons } from "@effect-jobs/playground-contracts/ScenarioFailures"
import { Cause, Effect, Exit, Layer, Result, Schema } from "effect"
import { EnqueueResult, JobIntegrityConflict, type PreparedJob } from "effect-jobs/JobContract"
import { JobEnqueue, JobPersistenceError } from "effect-jobs/JobEnqueue"
import { JobId } from "effect-jobs/JobId"
import * as Lifecycle from "effect-jobs/JobLifecycle"
import * as Codec from "effect-jobs/JobPayloadCodec"
import * as Policy from "effect-jobs/JobPolicy"
import { describe, expect, it } from "vitest"
import { captureTrace } from "../../../../tests/core/worker/CaptureTrace.js"
import { FakeProvider, InvariantViolation, RetryRejected } from "../../src/providers/FakeProvider.js"
import * as Provider from "../../src/providers/FakeProviderLayer.js"
import * as Definitions from "../../src/scenarios/Definitions.js"
import { dashboard } from "../../src/scenarios/Fixtures.js"
import * as Handlers from "../../src/scenarios/Handlers.js"
import * as Plan from "../../src/scenarios/Plan.js"
import * as PrivateDocument from "../../src/scenarios/PrivateDocument.js"
import * as Traffic from "../../src/scenarios/PrivateTraffic.js"
import { definitions, runPromise } from "./Setup.js"

const command = {
  sandbox: sandbox.ref,
  requestId: "synthetic-request",
  scenario: "success" as const,
  count: 6
}

const jobs = () => Plan.plan(command, sandbox.ref, 0)
const jobId = Schema.decodeSync(JobId)("synthetic-job")

const unwrap = <A, E>(result: Result.Result<A, E>): A => {
  if (Result.isFailure(result)) {
    throw new Error("unexpected lifecycle result")
  }

  return result.success
}

const initial = (availableAt = 1000): Lifecycle.JobSnapshot => ({
  jobId,
  policy: Policy.defaultPolicy,
  state: "Pending",
  availableAt,
  updatedAt: 1000,
  finalizedAttempts: 0,
  stalledCount: 0,
  lifecycleVersion: 0,
  leaseToken: null,
  leaseExpiresAt: null,
  completedAt: null,
  lastFailureCode: null
})

describe("deterministic application planning", () => {
  it("shares the named private-data queue with production and routing inventory", () => {
    expect(definitions.PrivateDataQueue.name).toBe("playground-private")
    expect(definitions.Producer.slots["private-data-export"].queue).toEqual(definitions.PrivateDataQueue)

    for (const job of [definitions.PrivateDataExport, definitions.SyntheticDocumentExport]) {
      expect(definitions.routes.find((route) => route.job === job)?.queue).toBe(definitions.PrivateDataQueue)
    }
  })

  it.each([
    ["success", "success"],
    ["deduplication", "success"],
    ["delayed-success", "success"],
    ["isolated", "isolated"],
    ["retry-then-success", "retry-then-success"],
    ["terminal-failure", "dead"],
    ["unknown-outcome", "accepted-response-lost"]
  ] as const)("maps frozen command %s to reproducible %s outcomes", async (scenario, expected) => {
    const planned = await runPromise(Plan.plan({ ...command, scenario }, sandbox.ref, 123))

    expect(
      planned.every(
        (job) => job.payload.version === 1 && job.payload.seed === 123 && job.payload.behavior === expected
      )
    ).toBe(true)
  })

  it("keeps internal traffic producer identities separate from matching manual request IDs", async () => {
    const manual = await runPromise(Plan.plan(command, sandbox.ref, 0))
    const internal = await runPromise(Plan.plan(command, sandbox.ref, 0, undefined, "private-traffic-v1"))
    expect(internal[0]!.producer.operationId).not.toBe(manual[0]!.producer.operationId)
    expect(internal[0]!.payload).toEqual(manual[0]!.payload)
  })

  it("replays a seed/version/request and spans six kinds, four queues and six slots", async () => {
    const first = await runPromise(jobs())
    expect(await runPromise(jobs())).toEqual(first)
    expect(first.map((job) => job.workload)).toEqual(Definitions.Workload.literals)
    expect(new Set(definitions.routes.map((route) => route.queue.name)).size).toBe(4)
    expect(new Set(first.map((job) => job.producer.slot)).size).toBe(6)
    expect((await runPromise(Plan.plan(command, sandbox.ref, 1)))[0]?.workload).toBe("image-processing")
    const batch = await runPromise(Plan.plan({ ...command, count: 10 }, sandbox.ref, 0))
    expect(new Set(batch.map((job) => JSON.stringify(job.producer))).size).toBe(10)
    expect(new Set(batch.map((job) => job.payload.order)).size).toBe(10)
    expect(new Set(batch.map((job) => job.payload.tenant)).size).toBeGreaterThan(2)
    expect(new Set(batch.map((job) => job.payload.actor)).size).toBeGreaterThan(2)

    for (const job of batch) {
      expect([job.payload.actor, job.payload.tenant, job.payload.order].join(" ")).not.toMatch(
        /demo|playground|synthetic/
      )
    }
  })

  it("rotates retries, rejections and review holds through every automatic workload", () => {
    const workloads = Definitions.Workload.literals

    for (const index of workloads.keys()) {
      const outcomes = Array.from({ length: 6 }, (_, pass) =>
        Traffic.profile(pass * workloads.length + index)
      )

      expect(outcomes).toEqual(expect.arrayContaining(["retry-then-success", "terminal-failure", "isolated"]))
    }
  })

  it("namespaces sandbox/generation/request without arbitrary caller producer IDs", async () => {
    const first = await runPromise(jobs())
    const nextRef = { ...sandbox.ref, generation: 2 }
    const next = await runPromise(Plan.plan({ ...command, sandbox: nextRef }, nextRef, 0))
    expect(next[0]?.producer).not.toEqual(first[0]?.producer)
    const other = await runPromise(Plan.plan({ ...command, requestId: "other" }, sandbox.ref, 0))
    expect(other[0]?.producer).not.toEqual(first[0]?.producer)

    for (const input of [
      { ...command, count: 11 },
      { ...command, producer: "foreign" },
      { ...command, sandbox: nextRef }
    ]) {
      expect(await runPromise(Effect.flip(Plan.plan(input, sandbox.ref, 0)))).toBeInstanceOf(
        Plan.InvalidScenario
      )
    }
  })

  it("only exports the planner outcome for both accepted and invalid requests", async () => {
    for (const count of [1, 11]) {
      const requestId = "synthetic-private-plan"

      const trace = await runPromise(
        captureTrace(Plan.plan({ ...command, count, requestId }, sandbox.ref, 0))
      )

      expect(Exit.isSuccess(trace.exit)).toBe(count === 1)

      expect(trace.spans.find((span) => span.name === "Playground.plan")).toMatchObject({
        parentSpanId: trace.parent.spanId,
        events: [],
        attributes: [
          {
            key: "playground.outcome",
            value: { stringValue: count === 1 ? "success" : "failure" }
          }
        ]
      })

      expect(trace.bytes).not.toContain(requestId)
      expect(trace.bytes).not.toContain(sandbox.ref.sandboxId)
      expect(trace.bytes).not.toMatch(/InvalidScenario|exception\.stacktrace/)
    }
  })

  it("uses actual lifecycle eligibility and recovery with repeatable attempt numbers", () => {
    const delayed = initial(2000)
    expect(Result.isFailure(Lifecycle.claim(delayed, "a", 1999, 1))).toBe(true)
    const active = unwrap(Lifecycle.claim(delayed, "a", 2000, 1))
    const recoverAt = active.leaseExpiresAt! + Lifecycle.recoveryMarginMillis
    const early = Lifecycle.recoverExpired(active, recoverAt - 1)
    expect(Result.isFailure(early)).toBe(true)
    const recovered = unwrap(Lifecycle.recoverExpired(active, recoverAt))
    expect(recovered.stalledCount).toBe(1)
    expect(recovered.finalizedAttempts).toBe(0)
    expect(Lifecycle.nextFinalizationNumber(recovered)).toBe(Lifecycle.nextFinalizationNumber(active))
    const resumed = unwrap(Lifecycle.claim(recovered, "b", recoverAt, 1))
    expect(resumed.state).toBe("Active")
  })

  it("decodes fixtures for every actual dashboard state and keeps unknown Active", () => {
    expect(new Set(dashboard.map((entry) => entry.detail.job.state))).toEqual(
      new Set(Lifecycle.JobState.literals)
    )

    expect(dashboard.find((entry) => entry.label === "unknown")?.detail.job.state).toBe("Active")

    expect(dashboard.find((entry) => entry.label === "delayed")?.detail.job.availableAt).toBeGreaterThan(
      1_800_000_000_000
    )

    expect(JSON.stringify(dashboard)).not.toMatch(
      /ciphertext|fingerprint|leaseToken|synthetic private export/
    )
  })
})

describe("fake provider ledger", () => {
  it.each(Definitions.Workload.literals)(
    "idempotently accepts %s without real provider calls",
    async (workload) => {
      await runPromise(
        Effect.gen(function* () {
          const provider = yield* FakeProvider
          const job = (yield* jobs())[0]!

          const input = {
            ...job,
            sandbox: job.payload.sandbox,
            workload,
            behavior: "success" as const,
            semanticProjection: new Uint8Array([1])
          }

          yield* Effect.all([provider.execute(input), provider.execute(input)], {
            concurrency: 2
          })

          expect(yield* provider.inspect(input)).toEqual({
            source: "mock",
            accepted: true,
            invocations: 2,
            effects: 1
          })

          const conflict = yield* Effect.flip(
            provider.execute({ ...input, semanticProjection: new Uint8Array([2]) })
          )

          expect(conflict._tag).toBe("PayloadConflict")
          expect((yield* provider.inspect(input))?.effects).toBe(1)
        }).pipe(Effect.provide(Provider.layer))
      )
    }
  )

  it("confirms rejection before retry and records acceptance before response loss/recovery", async () => {
    await runPromise(
      Effect.gen(function* () {
        const provider = yield* FakeProvider
        const job = (yield* jobs())[0]!

        const input = {
          sandbox: job.payload.sandbox,
          producer: job.producer,
          workload: job.workload,
          behavior: "retry-then-success" as const,
          semanticProjection: new Uint8Array([1])
        }

        expect((yield* Effect.flip(provider.execute(input)))._tag).toBe("RetryRejected")
        expect((yield* provider.inspect(input))?.effects).toBe(0)
        yield* provider.execute(input)
        expect((yield* provider.inspect(input))?.effects).toBe(1)

        const lost = {
          ...input,
          producer: {
            operation: definitions.Producer.operation,
            slot: input.producer.slot,
            operationId: "lost"
          },
          behavior: "accepted-response-lost" as const
        }

        const failure = yield* Effect.flip(provider.execute(lost))
        const unknown = Handlers.toJobFailure(job.workload, job.payload)(failure)
        expect(unknown._tag).toBe("OutcomeUnknown")
        expect(unwrap(Lifecycle.finalizationFromFailure(unknown))).toBeNull()
        expect((yield* provider.inspect(lost))?.accepted).toBe(true)
        yield* provider.execute(lost)

        expect(yield* provider.inspect(lost)).toEqual({
          source: "mock",
          accepted: true,
          invocations: 2,
          effects: 1
        })

        expect(
          yield* provider.inspect({
            ...lost,
            sandbox: { ...lost.sandbox, generation: 2 }
          })
        ).toBeUndefined()
      }).pipe(Effect.provide(Provider.layer))
    )
  })

  it("runs independent identities concurrently, caps storage, and rejects overflow before effects", async () => {
    await runPromise(
      Effect.gen(function* () {
        const provider = yield* FakeProvider
        const job = (yield* jobs())[0]!

        const inputs = Array.from({ length: 100 }, (_, index) => ({
          sandbox: job.payload.sandbox,
          producer: {
            operation: definitions.Producer.operation,
            slot: job.producer.slot,
            operationId: `independent-${index}`
          },
          workload: job.workload,
          behavior: "success" as const,
          semanticProjection: new Uint8Array([index])
        }))

        yield* Effect.all(inputs.map(provider.execute), { concurrency: 10 })
        expect((yield* provider.inspect(inputs[99]!))?.effects).toBe(1)

        const overflow = {
          ...inputs[0]!,
          producer: {
            operation: definitions.Producer.operation,
            slot: job.producer.slot,
            operationId: "overflow"
          }
        }

        expect((yield* Effect.flip(provider.execute(overflow)))._tag).toBe("LedgerFull")
        expect(yield* provider.inspect(overflow)).toBeUndefined()
      }).pipe(Effect.provide(Provider.layer))
    )
  })
})

describe("encrypted consumer payload and installed handlers", () => {
  it("distinguishes workload failures and requires retained rejection evidence for automatic resolution", async () => {
    const observed = await runPromise(
      Effect.gen(function* () {
        const provider = yield* FakeProvider
        const batch = yield* jobs()

        return yield* Effect.forEach(batch, (job) =>
          Effect.forEach(["retry-then-success", "dead", "isolated"] as const, (behavior) =>
            Effect.gen(function* () {
              const request = {
                sandbox: job.payload.sandbox,
                producer: { ...job.producer, operationId: `${job.producer.operationId}-${behavior}` },
                workload: job.workload,
                behavior,
                semanticProjection: new Uint8Array([1])
              }

              const outcome = yield* Effect.flip(provider.execute(request))
              const classify = Handlers.toJobFailure(job.workload, job.payload)
              const failure = classify(outcome)

              if (failure._tag === "OutcomeUnknown") {
                throw new Error("Missing recorded failure")
              }

              expect(failure._tag).toBe(
                { dead: "Dead", isolated: "Isolate", "retry-then-success": "Retry" }[behavior]
              )

              expect(reasons.get(failure.code)?.explanation).toBeTruthy()
              expect(classify(new InvariantViolation())).toMatchObject({ code: "provider_invariant" })

              const evidence = {
                state: "Dead",
                failureCode: failure.code,
                ...(yield* provider.inspect(request))
              }

              expect(hasRecordedRejection(evidence)).toBe(behavior !== "isolated")
              expect(hasRecordedRejection({ ...evidence, state: "Isolated" })).toBe(false)
              expect(hasRecordedRejection({ ...evidence, accepted: true })).toBe(false)
              expect(hasRecordedRejection({ ...evidence, invocations: 0 })).toBe(false)

              return failure.code
            })
          )
        )
      }).pipe(Effect.provide(Provider.layer))
    )

    expect(new Set(observed.flat()).size).toBe(18)
  })

  it.each(["defect", "interrupt"] as const)(
    "preserves mixed provider rejection plus %s instead of inferring a safe retry",
    async (kind) => {
      const mixed = Cause.combine(
        Cause.fail(new RetryRejected()),
        kind === "defect" ? Cause.die("synthetic-defect") : Cause.interrupt()
      )

      const providerLayer = Layer.succeed(
        FakeProvider,
        FakeProvider.of({
          execute: () => Effect.failCause(mixed),
          inspect: () => Effect.undefined
        })
      )

      const payload = (await runPromise(jobs()))[0]!.payload

      const producer = {
        operation: definitions.Producer.operation,
        operationId: "mixed",
        slot: "welcome-email"
      }

      const trace = await runPromise(
        captureTrace(
          Handlers.execute("welcome-email")({
            payload,
            context: {
              jobId,
              catalog: definitions.catalogFor(definitions.WelcomeEmail),
              producer,
              nextFinalizationNumber: 1
            }
          }).pipe(Effect.provide(providerLayer))
        )
      )

      const result = trace.exit

      expect(trace.spans.find((span) => span.name === "Playground.execute")).toMatchObject({
        parentSpanId: trace.parent.spanId,
        events: [],
        status: { code: 0 },
        attributes: [{ key: "playground.outcome", value: { stringValue: "failure" } }]
      })

      expect(trace.bytes).not.toMatch(/synthetic-defect|smtp_rate_limited|mailbox_busy|exception\.stacktrace/)
      expect(Exit.isFailure(result)).toBe(true)

      if (Exit.isFailure(result)) {
        expect(result.cause.reasons).toHaveLength(2)
        expect(Cause.hasFails(result.cause)).toBe(true)
        expect(Cause.hasDies(result.cause)).toBe(kind === "defect")
        expect(Cause.hasInterrupts(result.cause)).toBe(kind === "interrupt")
      }
    }
  )

  it("rejects a private document under fresh keys and mismatched tenant before provider acceptance", async () => {
    const payload = await runPromise(Effect.map(jobs(), (planned) => Plan.exportPayload(planned[3]!.payload)))

    const artifact = await runPromise(
      Codec.encodeJobPayload(definitions.ExportPayload, payload).pipe(
        Effect.provide(PrivateDocument.keysLayer)
      )
    )

    const failure = await runPromise(
      Effect.flip(Codec.decodeJobPayload(definitions.ExportPayload, artifact)).pipe(
        Effect.provide(PrivateDocument.keysLayer)
      )
    )

    expect(failure._tag).toBe("JobPayloadCodecError")

    await runPromise(
      Effect.gen(function* () {
        const provider = yield* FakeProvider

        const producer = {
          operation: definitions.Producer.operation,
          operationId: "wrong-tenant",
          slot: "private-data-export"
        }

        const result = yield* Effect.flip(
          Handlers.executeExport({
            payload: { ...payload, tenant: "demo-tenant-a" },
            context: {
              jobId,
              catalog: definitions.catalogFor(definitions.PrivateDataExport),
              producer,
              nextFinalizationNumber: 1
            }
          })
        )

        expect(result._tag).toBe("Isolate")
        expect(yield* provider.inspect({ sandbox: payload.sandbox, producer })).toBeUndefined()
      }).pipe(Effect.provide(Layer.merge(Provider.layer, PrivateDocument.keysLayer)))
    )
  })

  it.each(["retry-then-success", "accepted-response-lost"] as const)(
    "executes %s through installed handlers and actual lifecycle plans",
    async (behavior) => {
      const dependencies = Layer.mergeAll(Provider.layer, PrivateDocument.keysLayer)

      await runPromise(
        Effect.gen(function* () {
          const handlers = yield* definitions.group.handlers
          const provider = yield* FakeProvider
          const job = (yield* jobs())[0]!
          const payload = { ...job.payload, behavior }
          const encoded = yield* Codec.encodeJobPayload(Definitions.Payload, payload)
          const handler = handlers.welcomeEmail

          const context = {
            jobId,
            catalog: definitions.catalogFor(definitions.WelcomeEmail),
            producer: job.producer,
            nextFinalizationNumber: 1
          }

          const active = unwrap(Lifecycle.claim(initial(), "a", 1000, 1))
          const failure = yield* Effect.flip(handler(encoded, context))
          expect(failure._tag).toBe(behavior === "retry-then-success" ? "Retry" : "OutcomeUnknown")
          const finalization = unwrap(Lifecycle.finalizationFromFailure(failure))

          const recoverAt = active.leaseExpiresAt! + Lifecycle.recoveryMarginMillis

          const waiting =
            finalization === null
              ? unwrap(Lifecycle.recoverExpired(active, recoverAt))
              : unwrap(Lifecycle.finalize(active, unwrap(Lifecycle.ownershipOf(active)), finalization, 1001))

          const resumedAt = finalization === null ? recoverAt : waiting.availableAt
          const resumed = unwrap(Lifecycle.claim(waiting, "b", resumedAt, 1))
          expect(Lifecycle.nextFinalizationNumber(resumed)).toBe(finalization === null ? 1 : 2)

          yield* handler(encoded, {
            ...context,
            nextFinalizationNumber: Lifecycle.nextFinalizationNumber(resumed)
          })

          const completed = unwrap(
            Lifecycle.finalize(
              resumed,
              unwrap(Lifecycle.ownershipOf(resumed)),
              Lifecycle.JobFinalizations.Complete(),
              resumedAt + 1
            )
          )

          expect(completed.state).toBe("Completed")

          expect(
            (yield* provider.inspect({
              sandbox: payload.sandbox,
              producer: job.producer
            }))?.effects
          ).toBe(1)
        }).pipe(Effect.provide(Handlers.layerNoDeps.pipe(Layer.provideMerge(dependencies))))
      )
    }
  )

  it("encrypts typed private data with stable semantic equality and detects tampering", async () => {
    await runPromise(
      Effect.gen(function* () {
        const payload = Plan.exportPayload((yield* jobs())[3]!.payload)
        const one = yield* Codec.encodeJobPayload(definitions.ExportPayload, payload)
        const two = yield* Codec.encodeJobPayload(definitions.ExportPayload, payload)
        expect(one.payloadBytes).not.toEqual(two.payloadBytes)
        expect(one.semanticProjectionBytes).toEqual(two.semanticProjectionBytes)
        expect(new TextDecoder().decode(one.payloadBytes)).not.toContain(payload.document.note)
        expect(new TextDecoder().decode(one.semanticProjectionBytes)).not.toContain(payload.document.note)
        expect(yield* Codec.decodeJobPayload(definitions.ExportPayload, one)).toEqual(payload)

        const changed = yield* Codec.encodeJobPayload(definitions.ExportPayload, {
          ...payload,
          document: { ...payload.document, note: "changed synthetic document" }
        })

        expect(changed.semanticProjectionBytes).not.toEqual(one.semanticProjectionBytes)
        const wire = JSON.parse(new TextDecoder().decode(one.payloadBytes))
        wire.document.ciphertext[0] ^= 1

        const tampered = {
          ...one,
          payloadBytes: new TextEncoder().encode(JSON.stringify(wire))
        }

        const failure = yield* Effect.flip(Codec.decodeJobPayload(definitions.ExportPayload, tampered))
        expect(failure._tag).toBe("JobPayloadCodecError")
        expect(JSON.stringify(failure)).not.toContain(payload.document.note)
      }).pipe(Effect.provide(PrivateDocument.keysLayer))
    )
  })

  it("captures actual prepared bytes through enqueue and propagates changed-payload conflicts", async () => {
    // Public producer port mock, not a PG transaction or atomicity qualification.
    const stored = new Map<string, PreparedJob>()

    const enqueueLayer = Layer.succeed(
      JobEnqueue,
      JobEnqueue.of({
        enqueue: (prepare) =>
          Effect.flatMap(prepare, (prepared) =>
            Effect.suspend<EnqueueResult, JobIntegrityConflict, never>(() => {
              const id = JSON.stringify(prepared.producer)
              const previous = stored.get(id)

              if (previous) {
                if (
                  JSON.stringify(Array.from(previous.encoded.semanticProjectionBytes)) !==
                  JSON.stringify(Array.from(prepared.encoded.semanticProjectionBytes))
                ) {
                  return Effect.fail(new JobIntegrityConflict())
                }

                return Effect.succeed(EnqueueResult.AlreadyPresent({ jobId }))
              }

              stored.set(id, prepared)

              return Effect.succeed(EnqueueResult.Inserted({ jobId }))
            })
          ),
        enqueueStandalone: () =>
          Effect.fail(
            new JobPersistenceError({
              reason: "unqualified-storage",
              commitKnowledge: "NotCommitted"
            })
          )
      })
    )

    await runPromise(
      Effect.gen(function* () {
        const planned = (yield* jobs())[3]!
        expect((yield* Plan.enqueue(planned))._tag).toBe("Inserted")
        expect((yield* Plan.enqueue(planned))._tag).toBe("AlreadyPresent")

        expect(
          (yield* Effect.flip(
            Plan.enqueue({
              ...planned,
              payload: { ...planned.payload, order: "demo-order-a" }
            })
          ))._tag
        ).toBe("JobIntegrityConflict")

        const prepared = [...stored.values()][0]!
        expect(prepared.catalog).toEqual(definitions.catalogFor(definitions.SyntheticDocumentExport))

        expect(yield* Codec.decodeJobPayload(definitions.SyntheticExportPayload, prepared.encoded)).toEqual(
          Plan.exportPayload(planned.payload)
        )

        const bytes = prepared.encoded.payloadBytes

        expect(new TextDecoder().decode(bytes)).not.toContain(
          Plan.exportPayload(planned.payload).document.note
        )
      }).pipe(Effect.provide(enqueueLayer))
    )
  })

  it("installs every group handler and maps known terminal/invariant outcomes", async () => {
    const dependencies = Layer.mergeAll(Provider.layer, PrivateDocument.keysLayer)
    const installed = Handlers.layerNoDeps.pipe(Layer.provideMerge(dependencies))

    await runPromise(
      Effect.gen(function* () {
        const handlers = yield* definitions.group.handlers
        const aliases = Object.keys(definitions.group.definitions) as Array<keyof typeof handlers>
        const planned = yield* jobs()

        for (let index = 0; index < definitions.definitions.length; index++) {
          const definition = definitions.definitions[index]!
          const job = planned[index % planned.length]!

          const encoded =
            definition === definitions.SyntheticDocumentExport
              ? yield* Codec.encodeJobPayload(definitions.SyntheticExportPayload, {
                  ...job.payload,
                  document: {
                    subject: job.payload.actor,
                    tenant: job.payload.tenant,
                    note: "Synthetic fixture"
                  }
                })
              : definition === definitions.PrivateDataExport
                ? yield* Codec.encodeJobPayload(definitions.ExportPayload, Plan.exportPayload(job.payload))
                : yield* Codec.encodeJobPayload(Definitions.Payload, job.payload)

          const alias = aliases.find(
            (alias) => definitions.group.definitions[alias].name === definition.name
          )!

          yield* handlers[alias](encoded, {
            jobId,
            catalog: definitions.catalogFor(definition),
            producer:
              definition === definitions.SyntheticDocumentExport
                ? {
                    operation: definitions.Producer.operation,
                    slot: job.producer.slot,
                    operationId: "synthetic-document-fixture"
                  }
                : job.producer,
            nextFinalizationNumber: 1
          })
        }

        for (const [behavior, expected] of [
          ["dead", "Dead"],
          ["isolated", "Isolate"]
        ] as const) {
          const job = planned[0]!

          const encoded = yield* Codec.encodeJobPayload(Definitions.Payload, {
            ...job.payload,
            behavior
          })

          const failure = yield* Effect.flip(
            handlers.welcomeEmail(encoded, {
              jobId,
              catalog: definitions.catalogFor(definitions.WelcomeEmail),
              producer: {
                operation: definitions.Producer.operation,
                slot: job.producer.slot,
                operationId: behavior
              },
              nextFinalizationNumber: 1
            })
          )

          expect(failure._tag).toBe(expected)
          const finalization = unwrap(Lifecycle.finalizationFromFailure(failure))!
          const active = unwrap(Lifecycle.claim(initial(), "a", 1000, 1))

          expect(
            unwrap(Lifecycle.finalize(active, unwrap(Lifecycle.ownershipOf(active)), finalization, 1001))
              .state
          ).toBe(expected === "Dead" ? "Dead" : "Isolated")
        }
      }).pipe(Effect.provide(installed))
    )
  })
})
