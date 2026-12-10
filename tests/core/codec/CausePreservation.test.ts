import assert from "node:assert/strict"
import { Cause, Effect, Exit, Layer, Schema, SchemaGetter, SchemaIssue } from "effect"
import { TestClock } from "effect/testing"
import { it } from "vitest"
import * as Payload from "../../../src/JobPayload.js"
import * as Codec from "../../../src/JobPayloadCodec.js"
import * as Job from "../definitions/ProtocolJob.js"
import * as Queue from "../../../src/JobQueue.js"
import * as Policy from "../../../src/JobPolicy.js"
import * as Registry from "../definitions/ProtocolRegistry.js"
import * as Worker from "../worker/ProtocolWorker.js"
import * as Consumer from "../definitions/ProtocolConsumer.js"
import * as Runtime from "../worker/ProtocolWorker.js"
import { JobPayloadCodecError } from "../../../src/JobContract.js"
import type { EncodedJobPayload } from "../../../src/JobContract.js"
import { harness } from "../worker/Harness.js"
import { project } from "../../../src/internal/codec/ProtectedProjection.js"

const providerDetail = "PRIVATE_PROVIDER_DETAIL"
const releaseDefect = { fixture: "release-defect" }
const envelope = { fingerprint: "stable", ciphertext: "fixture" }
const Envelope = Schema.Struct({ fingerprint: Schema.String, ciphertext: Schema.String })
type ReleaseKind = "defect" | "interrupt"
const failureWithRelease = <E>(error: E, kind: ReleaseKind) =>
  Effect.acquireUseRelease(
    Effect.void,
    () => Effect.fail(error),
    () => (kind === "defect" ? Effect.die(releaseDefect) : Effect.interrupt)
  )

// Effect 4.1 elects Fail to Die when a finalizer dies. Construct an explicit
// mixed cause to test codec preservation independently; real finalizers are
// exercised separately below, without changing these original assertions.
const mixedFailure = <E>(error: E, kind: ReleaseKind) =>
  Effect.failCause(
    Cause.fromReasons<E>([
      ...Cause.fail(error).reasons,
      ...(kind === "defect" ? Cause.die(releaseDefect) : Cause.interrupt()).reasons
    ])
  )

const assertUnfinalized = async (
  schema: Schema.Codec<unknown, unknown>,
  encoded: EncodedJobPayload
) => {
  const definition = Effect.runSync(
    Job.make({
      queue: Effect.runSync(Queue.make("mixed-codec")),
      name: "receipt",
      payload: schema
    })
  )
  const store = harness([
    {
      catalog: definition.catalog,
      producer: { operation: "fixture", operationId: "one", slot: "receipt" },
      policy: Policy.defaultPolicy,
      encoded
    }
  ])
  let handlerCalls = 0
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* Layer.build(
        definition.handlerLayer(
          () =>
            Effect.sync(() => {
              handlerCalls++
            }),
          Codec.decodeJobPayload
        )
      )
      const worker = yield* Worker.make(store.store, {
        catalog: [definition],
        operationResponseBudgetMillis: 100
      })
      const consumer = yield* Consumer.make(definition.queue, {
        localConcurrency: 1,
        claimLimitPerRun: 1,
        recoveryLimitPerRun: 1
      })
      yield* Runtime.drain(consumer).pipe(Effect.provideService(Worker.JobWorker, worker))
    }).pipe(Effect.provide(Layer.merge(Registry.layer, TestClock.layer())), Effect.scoped)
  )
  assert.equal(handlerCalls, 0)
  assert.equal(store.calls.finalizations.length, 0)
  assert.equal(store.calls.finalizationReconciliations.length, 0)
  assert.equal(store.rows[0]!.snapshot.state, "Active")
  assert.equal(store.rows[0]!.snapshot.finalizedAttempts, 0)
}

const assertMixed = (exit: Exit.Exit<unknown, unknown>, kind: ReleaseKind) => {
  assert(Exit.isFailure(exit))
  assert.equal(exit.cause.reasons.length, 2)
  assert(Cause.hasFails(exit.cause))
  assert.equal(Cause.hasDies(exit.cause), kind === "defect")
  assert.equal(Cause.hasInterrupts(exit.cause), kind === "interrupt")
  for (const reason of exit.cause.reasons) {
    if (Cause.isFailReason(reason)) {
      assert(!JSON.stringify(reason.error).includes(providerDetail))
    }
    if (Cause.isDieReason(reason)) {
      assert.equal(reason.defect, releaseDefect)
    }
  }
  return exit.cause
}

it("does not treat a mixed projection probe as a schema mismatch", async () => {
  for (const kind of ["defect", "interrupt"] as const) {
    const member = Schema.declareConstructor<string>()(
      [],
      () => () =>
        mixedFailure(new SchemaIssue.Forbidden({ message: providerDetail }), kind)
    )
    const schema = Schema.Union([member, Schema.String])
    const cause = assertMixed(
      await Effect.runPromiseExit(project(schema.ast, "fixture")),
      kind
    )
    const reason = cause.reasons[0]!
    assert(Cause.isFailReason(reason))
    assert(reason.error instanceof JobPayloadCodecError)
    assert.equal(reason.error.reason, "invalid-schema")
  }
})

for (const kind of ["defect", "interrupt"] as const) {
  const encrypted = (direction: "open" | "seal") =>
    Effect.runSync(
      Payload.encrypted({
        schema: Schema.String,
        codec: {
          envelope: Envelope,
          open: () =>
            direction === "open"
              ? mixedFailure(
                  Object.assign(new Payload.JobEncryptionError(), { providerDetail }),
                  kind
                )
              : Effect.succeed("fixture"),
          seal: () =>
            direction === "seal"
              ? mixedFailure(
                  Object.assign(new Payload.JobEncryptionError(), { providerDetail }),
                  kind
                )
              : Effect.succeed(envelope)
        }
      })
    )

  const standard = (direction: "decode" | "encode") =>
    Schema.String.pipe(
      Schema.decodeTo(Schema.String, {
        decode: SchemaGetter.transformEffect((value) =>
          direction === "decode"
            ? mixedFailure(new SchemaIssue.Forbidden({ message: providerDetail }), kind)
            : Effect.succeed(value)
        ),
        encode: SchemaGetter.transformEffect((value) =>
          direction === "encode"
            ? mixedFailure(new SchemaIssue.Forbidden({ message: providerDetail }), kind)
            : Effect.succeed(value)
        )
      })
    )

  it(`preserves Fail plus ${kind} through encrypted open and standard decode without finalizing`, async () => {
    const schema = encrypted("open")
    const encoded = await Effect.runPromise(Codec.encodeJobPayload(schema, "fixture"))
    assertMixed(
      await Effect.runPromiseExit(Schema.decodeUnknownEffect(schema)(envelope)),
      kind
    )
    const cause = assertMixed(
      await Effect.runPromiseExit(Codec.decodeJobPayload(schema, encoded)),
      kind
    )
    assert(Cause.isFailReason(cause.reasons[0]!))
    assert(cause.reasons[0].error instanceof JobPayloadCodecError)

    await assertUnfinalized(schema, encoded)
  })

  it(`preserves Fail plus ${kind} through encrypted seal and standard encode`, async () => {
    const schema = encrypted("seal")
    assertMixed(await Effect.runPromiseExit(Schema.encodeEffect(schema)("fixture")), kind)
    assertMixed(
      await Effect.runPromiseExit(Codec.encodeJobPayload(schema, "fixture")),
      kind
    )
  })

  it(`preserves Fail plus ${kind} at the independent standard decoder boundary`, async () => {
    const schema = standard("decode")
    const encoded = await Effect.runPromise(Codec.encodeJobPayload(schema, "fixture"))
    const native = await Effect.runPromiseExit(
      Schema.decodeUnknownEffect(schema)("fixture")
    )
    assert(Exit.isFailure(native))
    assert.equal(native.cause.reasons.length, 2)
    const cause = assertMixed(
      await Effect.runPromiseExit(Codec.decodeJobPayload(schema, encoded)),
      kind
    )
    assert(Cause.isFailReason(cause.reasons[0]!))
    assert(cause.reasons[0].error instanceof JobPayloadCodecError)
  })

  it(`preserves Fail plus ${kind} at the independent standard encoder boundary`, async () => {
    const schema = standard("encode")
    const native = await Effect.runPromiseExit(Schema.encodeEffect(schema)("fixture"))
    assert(Exit.isFailure(native))
    assert.equal(native.cause.reasons.length, 2)
    const cause = assertMixed(
      await Effect.runPromiseExit(Codec.encodeJobPayload(schema, "fixture")),
      kind
    )
    assert(Cause.isFailReason(cause.reasons[0]!))
    assert(cause.reasons[0].error instanceof JobPayloadCodecError)
  })

  it(`preserves native finalizer ${kind} normalization without finalizing a job`, async () => {
    const verify = (exit: Exit.Exit<unknown, unknown>, original: unknown) => {
      assert(Exit.isFailure(exit))
      assert.equal(exit.cause.reasons.length, 2)
      assert.equal(Cause.hasFails(exit.cause), kind === "interrupt")
      assert.equal(Cause.hasDies(exit.cause), kind === "defect")
      assert.equal(Cause.hasInterrupts(exit.cause), kind === "interrupt")
      if (kind === "defect") {
        const first = exit.cause.reasons[0]!
        const second = exit.cause.reasons[1]!
        assert(Cause.isDieReason(first))
        assert.equal(first.defect, original)
        assert(Cause.isDieReason(second))
        assert.equal(second.defect, releaseDefect)
      } else {
        const first = exit.cause.reasons[0]!
        assert(Cause.isFailReason(first))
        assert(first.error instanceof JobPayloadCodecError)
      }
    }
    for (const direction of ["open", "seal"] as const) {
      const error = new Payload.JobEncryptionError()
      const schema = Effect.runSync(
        Payload.encrypted({
          schema: Schema.String,
          codec: {
            envelope: Envelope,
            open: () =>
              direction === "open"
                ? failureWithRelease(error, kind)
                : Effect.succeed("fixture"),
            seal: () =>
              direction === "seal"
                ? failureWithRelease(error, kind)
                : Effect.succeed(envelope)
          }
        })
      )
      if (direction === "open") {
        const encoded = await Effect.runPromise(Codec.encodeJobPayload(schema, "fixture"))
        verify(
          await Effect.runPromiseExit(Codec.decodeJobPayload(schema, encoded)),
          error
        )
        await assertUnfinalized(schema, encoded)
      } else {
        verify(
          await Effect.runPromiseExit(Codec.encodeJobPayload(schema, "fixture")),
          error
        )
      }
    }
    for (const direction of ["decode", "encode"] as const) {
      const error = new SchemaIssue.Forbidden({ message: "finalizer fixture" })
      const schema = Schema.String.pipe(
        Schema.decodeTo(Schema.String, {
          decode: SchemaGetter.transformEffect((value) =>
            direction === "decode"
              ? failureWithRelease(error, kind)
              : Effect.succeed(value)
          ),
          encode: SchemaGetter.transformEffect((value) =>
            direction === "encode"
              ? failureWithRelease(error, kind)
              : Effect.succeed(value)
          )
        })
      )
      if (direction === "decode") {
        const encoded = await Effect.runPromise(Codec.encodeJobPayload(schema, "fixture"))
        verify(
          await Effect.runPromiseExit(Codec.decodeJobPayload(schema, encoded)),
          error
        )
        await assertUnfinalized(schema, encoded)
      } else {
        verify(
          await Effect.runPromiseExit(Codec.encodeJobPayload(schema, "fixture")),
          error
        )
      }
    }
  })
}
