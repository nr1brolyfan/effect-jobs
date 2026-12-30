import { assert, expect, it } from "@effect/vitest"
import * as Array from "effect/Array"
import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as MutableRef from "effect/MutableRef"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import * as Str from "effect/String"
import { Payload } from "../../../src/index.js"
import { JobPayloadCodecError } from "../../../src/internal/codec/Artifact.js"
import { canonicalText, canonicalBytes } from "../../../src/internal/codec/CanonicalJson.js"
import { project } from "../../../src/internal/codec/ProtectedProjection.js"
import * as Codec from "../../../src/JobPayloadCodec.js"

it("returns recoverable canonical validation as a typed Result without throwing", () => {
  const invalid = canonicalText({ value: Infinity }, 65536, "payload-too-large")
  assert(Result.isFailure(invalid))
  assert(invalid.failure instanceof JobPayloadCodecError)
  assert.strictEqual(invalid.failure.reason, "invalid-json-value")
})

it.effect("preserves canonical reason precedence and isolates repeated executions", () =>
  Effect.gen(function* () {
    const input = { value: "before" }
    const effect = canonicalBytes(input, 65536, "payload-too-large")
    const first = yield* effect
    // oxlint-disable-next-line effect-jobs/no-mutation -- Re-running the same effect must observe changed input.
    input.value = "after"
    const results = yield* Effect.all([effect, effect], { concurrency: 2 })
    assert.strictEqual(new TextDecoder().decode(first), '{"value":"before"}')
    assert.strictEqual(new TextDecoder().decode(results[0]), '{"value":"after"}')
    expect(results[0]).toStrictEqual(results[1])
    assert.notStrictEqual(results[0], results[1])
    const error = yield* Effect.flip(canonicalBytes([Infinity], 1, "payload-too-large"))
    assert.strictEqual(error.reason, "payload-too-large")
  })
)

it.effect("retains bounded typed failures for foreign proxy and artifact access exceptions", () =>
  Effect.gen(function* () {
    const proxy = new Proxy(
      {},
      {
        getPrototypeOf() {
          // oxlint-disable-next-line effect-jobs/no-throw -- Simulate a foreign proxy rejecting prototype inspection.
          throw new Error("PRIVATE")
        }
      }
    )

    const canonical = yield* Effect.flip(canonicalBytes(proxy, 65536, "payload-too-large"))
    assert.strictEqual(canonical.reason, "invalid-json-value")

    const artifact = Object.defineProperty({}, "formatVersion", {
      get() {
        // oxlint-disable-next-line effect-jobs/no-throw -- Simulate an inaccessible artifact version.
        throw new Error("PRIVATE")
      }
    })

    // @ts-expect-error This partial artifact throws before any payload fields can be read.
    const decoded = yield* Effect.flip(Codec.decodeJobPayload(Schema.Null, artifact))
    assert.strictEqual(decoded.reason, "invalid-encoding")
    assert.strictEqual(Str.includes(String(decoded), "PRIVATE"), false)
  })
)

it.effect("reinitializes protected projection scratch and stops before later foreign reads", () =>
  Effect.gen(function* () {
    const schema = Schema.Array(Payload.protected(Schema.Unknown))
    const input = Array.makeBy(16, () => ({ fingerprint: "stable" }))
    const effect = project(schema.ast, input)
    const results = yield* Effect.all([effect, effect], { concurrency: 2 })
    expect(results[0]).toStrictEqual(results[1])
    assert.notStrictEqual(results[0], results[1])
    const reads = MutableRef.make(0)
    const invalid: Array<unknown> = [{}, null]

    Object.defineProperty(invalid, "1", {
      get() {
        MutableRef.increment(reads)
        // oxlint-disable-next-line effect-jobs/no-throw -- Detect access after the first invalid protected value.
        throw new Error("PRIVATE")
      }
    })

    const exit = yield* Effect.exit(project(schema.ast, invalid))
    assert(Exit.isFailure(exit))
    const reason = exit.cause.reasons[0]
    assert(reason)
    assert(Cause.isFailReason(reason))
    assert.strictEqual(reason.error.reason, "invalid-protected-value")
    assert.strictEqual(MutableRef.get(reads), 0)
  })
)

it.effect("preserves artifact validation precedence and laziness before application decoding", () =>
  Effect.gen(function* () {
    const projection = Object.defineProperty(new Uint8Array(), "byteLength", {
      get() {
        // oxlint-disable-next-line effect-jobs/no-throw -- Detect projection access before payload size validation.
        throw new Error("PRIVATE")
      }
    })

    const artifact = {
      formatVersion: 1 as const,
      payloadBytes: new Uint8Array(65537),
      semanticProjectionBytes: projection
    }

    const effect = Codec.decodeJobPayload(Schema.Null, artifact)
    const error = yield* Effect.flip(effect)
    assert.strictEqual(error.reason, "payload-too-large")
    const malformed = { ...artifact, formatVersion: 2 }

    // @ts-expect-error Unsupported artifact versions must fail before payload size checks.
    const malformedError = yield* Effect.flip(Codec.decodeJobPayload(Schema.Null, malformed))

    assert.strictEqual(malformedError.reason, "invalid-encoding")
    const reads = MutableRef.make(0)

    const readable = Object.defineProperty({}, "formatVersion", {
      get() {
        MutableRef.increment(reads)

        return 2
      }
    })

    // @ts-expect-error The partial artifact exposes only an unsupported version to count reads.
    const deferred = Codec.decodeJobPayload(Schema.Null, readable)
    assert.strictEqual(MutableRef.get(reads), 0)
    yield* Effect.flip(deferred)
    yield* Effect.flip(deferred)
    assert.strictEqual(MutableRef.get(reads), 2)
  })
)
