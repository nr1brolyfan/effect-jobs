import { assert, it } from "@effect/vitest"
import * as Array from "effect/Array"
import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Layer from "effect/Layer"
import * as Match from "effect/Match"
import * as Number from "effect/Number"
import * as Ref from "effect/Ref"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import * as SchemaGetter from "effect/SchemaGetter"
import * as SchemaIssue from "effect/SchemaIssue"
import * as String from "effect/String"
import { Job, Jobs, Payload } from "../../../src/index.ts"
import { JobPayloadCodecError } from "../../../src/internal/codec/Artifact.ts"
import type { EncodedJobPayload } from "../../../src/internal/codec/Artifact.ts"
import { project } from "../../../src/internal/codec/ProtectedProjection.ts"
import * as Codec from "../../../src/JobPayloadCodec.ts"
import * as TestJobs from "../../../src/TestJobs.ts"
import { seed } from "./Seed.ts"

const providerDetail = "PRIVATE_PROVIDER_DETAIL"
const releaseDefect = { fixture: "release-defect" }
const envelope = { fingerprint: "stable", ciphertext: "fixture" }
const Envelope = Schema.Struct({ fingerprint: Schema.String, ciphertext: Schema.String })
type ReleaseKind = "defect" | "interrupt"

const failureWithRelease = <E>(error: E, kind: ReleaseKind) =>
  Effect.acquireUseRelease(
    Effect.void,
    () => Effect.fail(error),
    () =>
      Match.value(kind).pipe(
        Match.when("defect", () => Effect.die(releaseDefect)),
        Match.orElse(() => Effect.interrupt)
      )
  )

// Construct a mixed cause independently of Effect's finalizer normalization.
const mixedFailure = <E>(error: E, kind: ReleaseKind) =>
  Effect.failCause(
    Cause.fromReasons<E>([
      ...Cause.fail(error).reasons,
      ...Match.value(kind).pipe(
        Match.when("defect", () => Cause.die(releaseDefect)),
        Match.orElse(() => Cause.interrupt())
      ).reasons
    ])
  )

function* assertRoutingFailure(
  schema: Schema.Codec<unknown, unknown>,
  encoded: EncodedJobPayload,
  kind: ReleaseKind
) {
  const definition = Job.make("receipt", { input: schema })
  const handlerCalls = yield* Ref.make(0)
  const handler = definition.handle(() => Ref.update(handlerCalls, Number.increment))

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
    assert.strictEqual(exit.value.started, 0)
    assert.strictEqual(exit.value.settled, 0)
    assert.strictEqual(status.attempt, 0)

    Match.value(kind).pipe(
      Match.when("interrupt", () => {
        assert.strictEqual(status._tag, "Queued")
        assert.strictEqual(status.failure, null)
      }),
      Match.orElse(() => {
        assert.strictEqual(status._tag, "Failed")
        assert.strictEqual(status.failure, "InvalidData")
      })
    )
  }).pipe(Effect.provide(live))

  assert.strictEqual(yield* Ref.get(handlerCalls), 0)
}

const assertMixed = (exit: Exit.Exit<unknown, unknown>, kind: ReleaseKind) => {
  assert(Exit.isFailure(exit))
  assert.strictEqual(exit.cause.reasons.length, 2)
  assert(Cause.hasFails(exit.cause))
  assert.strictEqual(Cause.hasDies(exit.cause), kind === "defect")
  assert.strictEqual(Cause.hasInterrupts(exit.cause), kind === "interrupt")

  Array.forEach(exit.cause.reasons, (reason) => {
    Match.value(reason).pipe(
      Match.tag("Fail", ({ error }) => {
        const serialized = Schema.encodeUnknownResult(Schema.fromJsonString(Schema.Unknown))(error)
        assert(Result.isSuccess(serialized))
        assert(!String.includes(serialized.success, providerDetail))
      }),
      Match.tag("Die", ({ defect }) => assert.strictEqual(defect, releaseDefect)),
      Match.tag("Interrupt", () => undefined),
      Match.exhaustive
    )
  })

  return exit.cause
}

it.effect("does not treat a mixed projection probe as a schema mismatch", () =>
  Effect.gen(function* () {
    yield* Effect.forEach(
      ["defect", "interrupt"] as const,
      (kind) =>
        Effect.gen(function* () {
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
          assert.strictEqual(reason.error.reason, "invalid-schema")
        }),
      { discard: true }
    )
  })
)

Array.forEach(["defect", "interrupt"] as const, (kind) => {
  const encrypted = (direction: "open" | "seal") =>
    Payload.encrypted({
      schema: Schema.String,
      codec: {
        envelope: Envelope,
        open: () =>
          Match.value(direction).pipe(
            Match.when("open", () =>
              mixedFailure(Object.assign(new Payload.JobEncryptionError(), { providerDetail }), kind)
            ),
            Match.orElse(() => Effect.succeed("fixture"))
          ),
        seal: () =>
          Match.value(direction).pipe(
            Match.when("seal", () =>
              mixedFailure(Object.assign(new Payload.JobEncryptionError(), { providerDetail }), kind)
            ),
            Match.orElse(() => Effect.succeed(envelope))
          )
      }
    })

  const standard = (direction: "decode" | "encode") =>
    Schema.String.pipe(
      Schema.decodeTo(Schema.String, {
        decode: SchemaGetter.transformEffect((value) =>
          Match.value(direction).pipe(
            Match.when("decode", () =>
              mixedFailure(new SchemaIssue.Forbidden({ message: providerDetail }), kind)
            ),
            Match.orElse(() => Effect.succeed(value))
          )
        ),
        encode: SchemaGetter.transformEffect((value) =>
          Match.value(direction).pipe(
            Match.when("encode", () =>
              mixedFailure(new SchemaIssue.Forbidden({ message: providerDetail }), kind)
            ),
            Match.orElse(() => Effect.succeed(value))
          )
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
      assert.strictEqual(native.cause.reasons.length, 2)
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
      assert.strictEqual(native.cause.reasons.length, 2)
      const cause = assertMixed(yield* Effect.exit(Codec.encodeJobPayload(schema, "fixture")), kind)
      assert(cause.reasons[0] && Cause.isFailReason(cause.reasons[0]))
      assert(cause.reasons[0].error instanceof JobPayloadCodecError)
    })
  )

  it.effect(`preserves native finalizer ${kind} normalization before claim`, () =>
    Effect.gen(function* () {
      const verify = (exit: Exit.Exit<unknown, unknown>, original: unknown) => {
        assert(Exit.isFailure(exit))
        assert.strictEqual(exit.cause.reasons.length, 2)
        assert.strictEqual(Cause.hasFails(exit.cause), kind === "interrupt")
        assert.strictEqual(Cause.hasDies(exit.cause), kind === "defect")
        assert.strictEqual(Cause.hasInterrupts(exit.cause), kind === "interrupt")

        Match.value(kind).pipe(
          Match.when("defect", () => {
            const first = exit.cause.reasons[0]
            assert(first)
            const second = exit.cause.reasons[1]
            assert(second)
            assert(Cause.isDieReason(first))
            assert.strictEqual(first.defect, original)
            assert(Cause.isDieReason(second))
            assert.strictEqual(second.defect, releaseDefect)
          }),
          Match.orElse(() => {
            const first = exit.cause.reasons[0]
            assert(first)
            assert(Cause.isFailReason(first))
            assert(first.error instanceof JobPayloadCodecError)
          })
        )
      }

      yield* Effect.forEach(
        ["open", "seal"] as const,
        (direction) =>
          Effect.gen(function* () {
            const error = new Payload.JobEncryptionError()

            const schema = yield* Payload.encrypted({
              schema: Schema.String,
              codec: {
                envelope: Envelope,
                open: () =>
                  Match.value(direction).pipe(
                    Match.when("open", () => failureWithRelease(error, kind)),
                    Match.orElse(() => Effect.succeed("fixture"))
                  ),
                seal: () =>
                  Match.value(direction).pipe(
                    Match.when("seal", () => failureWithRelease(error, kind)),
                    Match.orElse(() => Effect.succeed(envelope))
                  )
              }
            })

            yield* Match.value(direction).pipe(
              Match.when("open", () =>
                Effect.gen(function* () {
                  const encoded = yield* Codec.encodeJobPayload(schema, "fixture")
                  verify(yield* Effect.exit(Codec.decodeJobPayload(schema, encoded)), error)
                  yield* assertRoutingFailure(schema, encoded, kind)
                })
              ),
              Match.orElse(() =>
                Effect.gen(function* () {
                  verify(yield* Effect.exit(Codec.encodeJobPayload(schema, "fixture")), error)
                })
              )
            )
          }),
        { discard: true }
      )

      yield* Effect.forEach(
        ["decode", "encode"] as const,
        (direction) =>
          Effect.gen(function* () {
            const error = new SchemaIssue.Forbidden({ message: "finalizer fixture" })

            const schema = Schema.String.pipe(
              Schema.decodeTo(Schema.String, {
                decode: SchemaGetter.transformEffect((value) =>
                  Match.value(direction).pipe(
                    Match.when("decode", () => failureWithRelease(error, kind)),
                    Match.orElse(() => Effect.succeed(value))
                  )
                ),
                encode: SchemaGetter.transformEffect((value) =>
                  Match.value(direction).pipe(
                    Match.when("encode", () => failureWithRelease(error, kind)),
                    Match.orElse(() => Effect.succeed(value))
                  )
                )
              })
            )

            yield* Match.value(direction).pipe(
              Match.when("decode", () =>
                Effect.gen(function* () {
                  const encoded = yield* Codec.encodeJobPayload(schema, "fixture")
                  verify(yield* Effect.exit(Codec.decodeJobPayload(schema, encoded)), error)
                  yield* assertRoutingFailure(schema, encoded, kind)
                })
              ),
              Match.orElse(() =>
                Effect.gen(function* () {
                  verify(yield* Effect.exit(Codec.encodeJobPayload(schema, "fixture")), error)
                })
              )
            )
          }),
        { discard: true }
      )
    })
  )
})
