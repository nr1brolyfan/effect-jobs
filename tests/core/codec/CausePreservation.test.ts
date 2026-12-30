import assert from "node:assert/strict"
import { it } from "@effect/vitest"
import { Cause, Effect, Exit, Layer, Schema, SchemaGetter, SchemaIssue } from "effect"
import { Job, Jobs, Payload } from "../../../src/index.js"
import { JobPayloadCodecError } from "../../../src/internal/codec/Artifact.js"
import type { EncodedJobPayload } from "../../../src/internal/codec/Artifact.js"
import { project } from "../../../src/internal/codec/ProtectedProjection.js"
import * as Codec from "../../../src/JobPayloadCodec.js"
import * as TestJobs from "../../../src/TestJobs.js"
import { seed } from "./Seed.js"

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

// Construct a mixed cause independently of Effect's finalizer normalization.
const mixedFailure = <E>(error: E, kind: ReleaseKind) =>
  Effect.failCause(
    Cause.fromReasons<E>([
      ...Cause.fail(error).reasons,
      ...(kind === "defect" ? Cause.die(releaseDefect) : Cause.interrupt()).reasons
    ])
  )

function* assertRoutingFailure(
  schema: Schema.Codec<unknown, unknown>,
  encoded: EncodedJobPayload,
  kind: ReleaseKind
) {
  const definition = Job.make("receipt", { input: schema })
  let handlerCalls = 0

  const handler = definition.handle(() =>
    Effect.sync(() => {
      handlerCalls++
    })
  )

  const live = Layer.merge(Jobs.client(definition), Jobs.worker(handler)).pipe(
    Layer.provideMerge(TestJobs.layer)
  )

  yield* Effect.gen(function* () {
    const id = yield* seed(definition, encoded)
    const exit = yield* Effect.exit(Jobs.drain())
    const status = yield* definition.run(id).status
    // The codec preserves its cause. Dispatch observes the decoder's exit
    // without propagating a child interruption to the caller of drain.
    assert(Exit.isSuccess(exit))
    assert.equal(exit.value.started, 0)
    assert.equal(exit.value.settled, 0)
    assert.equal(status.attempt, 0)

    if (kind === "interrupt") {
      assert.equal(status._tag, "Queued")
      assert.equal(status.failure, null)
    } else {
      assert.equal(status._tag, "Failed")
      assert.equal(status.failure, "InvalidData")
    }
  }).pipe(Effect.provide(live))

  assert.equal(handlerCalls, 0)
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

it.effect("does not treat a mixed projection probe as a schema mismatch", () =>
  Effect.gen(function* () {
    for (const kind of ["defect", "interrupt"] as const) {
      const member = Schema.declareConstructor<string>()(
        [],
        () => () => mixedFailure(new SchemaIssue.Forbidden({ message: providerDetail }), kind)
      )

      const schema = Schema.Union([member, Schema.String])
      const cause = assertMixed(yield* Effect.exit(project(schema.ast, "fixture")), kind)
      const reason = cause.reasons[0]
      assert(reason)
      assert(Cause.isFailReason(reason))
      assert(reason.error instanceof JobPayloadCodecError)
      assert.equal(reason.error.reason, "invalid-schema")
    }
  })
)

for (const kind of ["defect", "interrupt"] as const) {
  const encrypted = (direction: "open" | "seal") =>
    Payload.encrypted({
      schema: Schema.String,
      codec: {
        envelope: Envelope,
        open: () =>
          direction === "open"
            ? mixedFailure(Object.assign(new Payload.JobEncryptionError(), { providerDetail }), kind)
            : Effect.succeed("fixture"),
        seal: () =>
          direction === "seal"
            ? mixedFailure(Object.assign(new Payload.JobEncryptionError(), { providerDetail }), kind)
            : Effect.succeed(envelope)
      }
    })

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

  it.effect(`preserves Fail plus ${kind} through encrypted open and standard decode before claim`, () =>
    Effect.gen(function* () {
      const schema = yield* encrypted("open")
      const encoded = yield* Codec.encodeJobPayload(schema, "fixture")
      assertMixed(yield* Effect.exit(Schema.decodeUnknownEffect(schema)(envelope)), kind)
      const cause = assertMixed(yield* Effect.exit(Codec.decodeJobPayload(schema, encoded)), kind)
      assert(cause.reasons[0] && Cause.isFailReason(cause.reasons[0]))
      assert(cause.reasons[0].error instanceof JobPayloadCodecError)

      yield* assertRoutingFailure(schema, encoded, kind)
    })
  )

  it.effect(`preserves Fail plus ${kind} through encrypted seal and standard encode`, () =>
    Effect.gen(function* () {
      const schema = yield* encrypted("seal")
      assertMixed(yield* Effect.exit(Schema.encodeEffect(schema)("fixture")), kind)
      assertMixed(yield* Effect.exit(Codec.encodeJobPayload(schema, "fixture")), kind)
    })
  )

  it.effect(`preserves Fail plus ${kind} at the independent standard decoder boundary`, () =>
    Effect.gen(function* () {
      const schema = standard("decode")
      const encoded = yield* Codec.encodeJobPayload(schema, "fixture")
      const native = yield* Effect.exit(Schema.decodeUnknownEffect(schema)("fixture"))
      assert(Exit.isFailure(native))
      assert.equal(native.cause.reasons.length, 2)
      const cause = assertMixed(yield* Effect.exit(Codec.decodeJobPayload(schema, encoded)), kind)
      assert(cause.reasons[0] && Cause.isFailReason(cause.reasons[0]))
      assert(cause.reasons[0].error instanceof JobPayloadCodecError)
    })
  )

  it.effect(`preserves Fail plus ${kind} at the independent standard encoder boundary`, () =>
    Effect.gen(function* () {
      const schema = standard("encode")
      const native = yield* Effect.exit(Schema.encodeEffect(schema)("fixture"))
      assert(Exit.isFailure(native))
      assert.equal(native.cause.reasons.length, 2)
      const cause = assertMixed(yield* Effect.exit(Codec.encodeJobPayload(schema, "fixture")), kind)
      assert(cause.reasons[0] && Cause.isFailReason(cause.reasons[0]))
      assert(cause.reasons[0].error instanceof JobPayloadCodecError)
    })
  )

  it.effect(`preserves native finalizer ${kind} normalization before claim`, () =>
    Effect.gen(function* () {
      const verify = (exit: Exit.Exit<unknown, unknown>, original: unknown) => {
        assert(Exit.isFailure(exit))
        assert.equal(exit.cause.reasons.length, 2)
        assert.equal(Cause.hasFails(exit.cause), kind === "interrupt")
        assert.equal(Cause.hasDies(exit.cause), kind === "defect")
        assert.equal(Cause.hasInterrupts(exit.cause), kind === "interrupt")

        if (kind === "defect") {
          const first = exit.cause.reasons[0]
          assert(first)
          const second = exit.cause.reasons[1]
          assert(second)
          assert(Cause.isDieReason(first))
          assert.equal(first.defect, original)
          assert(Cause.isDieReason(second))
          assert.equal(second.defect, releaseDefect)
        } else {
          const first = exit.cause.reasons[0]
          assert(first)
          assert(Cause.isFailReason(first))
          assert(first.error instanceof JobPayloadCodecError)
        }
      }

      for (const direction of ["open", "seal"] as const) {
        const error = new Payload.JobEncryptionError()

        const schema = yield* Payload.encrypted({
          schema: Schema.String,
          codec: {
            envelope: Envelope,
            open: () => (direction === "open" ? failureWithRelease(error, kind) : Effect.succeed("fixture")),
            seal: () => (direction === "seal" ? failureWithRelease(error, kind) : Effect.succeed(envelope))
          }
        })

        if (direction === "open") {
          const encoded = yield* Codec.encodeJobPayload(schema, "fixture")
          verify(yield* Effect.exit(Codec.decodeJobPayload(schema, encoded)), error)
          yield* assertRoutingFailure(schema, encoded, kind)
        } else {
          verify(yield* Effect.exit(Codec.encodeJobPayload(schema, "fixture")), error)
        }
      }

      for (const direction of ["decode", "encode"] as const) {
        const error = new SchemaIssue.Forbidden({ message: "finalizer fixture" })

        const schema = Schema.String.pipe(
          Schema.decodeTo(Schema.String, {
            decode: SchemaGetter.transformEffect((value) =>
              direction === "decode" ? failureWithRelease(error, kind) : Effect.succeed(value)
            ),
            encode: SchemaGetter.transformEffect((value) =>
              direction === "encode" ? failureWithRelease(error, kind) : Effect.succeed(value)
            )
          })
        )

        if (direction === "decode") {
          const encoded = yield* Codec.encodeJobPayload(schema, "fixture")
          verify(yield* Effect.exit(Codec.decodeJobPayload(schema, encoded)), error)
          yield* assertRoutingFailure(schema, encoded, kind)
        } else {
          verify(yield* Effect.exit(Codec.encodeJobPayload(schema, "fixture")), error)
        }
      }
    })
  )
}
