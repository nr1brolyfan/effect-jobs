import { describe, expect, it } from "@effect/vitest"
import { Cause, Context, Effect, Exit, Layer, Schema, SchemaGetter } from "effect"
import { Job, Jobs, Payload } from "../../../src/index.js"
import { encryptionBoundary } from "../../../src/internal/codec/EncryptedBoundary.js"
import { decodeJobPayload, encodeJobPayload } from "../../../src/JobPayloadCodec.js"
import * as TestJobs from "../../../src/TestJobs.js"

const Envelope = Schema.Struct({ ciphertext: Schema.String, fingerprint: Schema.String })

const codec: Payload.EncryptionCodec<string, typeof Envelope> = {
  envelope: Envelope,
  seal: (value) => Effect.succeed({ ciphertext: value, fingerprint: "stable" }),
  open: (value) => Effect.succeed(value.ciphertext)
}

const failedSetup = (schema: Schema.Top, envelope: Schema.Codec<unknown> = Envelope) =>
  Effect.exit(
    Payload.encrypted({
      schema,
      codec: {
        envelope,
        seal: () => Effect.die("unused"),
        open: () => Effect.die("unused")
      }
    })
  )

const expectSetupFailure = (
  exit: Exit.Exit<unknown, Payload.InvalidEncryptedSchema>,
  reason: Payload.InvalidEncryptedSchema["reason"]
) => {
  expect(Exit.isFailure(exit)).toBe(true)

  if (Exit.isFailure(exit)) {
    expect(exit.cause.reasons).toHaveLength(1)

    expect(exit.cause.reasons[0]).toMatchObject({
      _tag: "Fail",
      error: { _tag: "InvalidEncryptedSchema", reason }
    })

    expect(Cause.hasDies(exit.cause)).toBe(false)
  }
}

describe("lazy encrypted schema setup", () => {
  it.effect("reads options only on execution and reports invalid envelopes as typed failures", () =>
    Effect.gen(function* () {
      let reads = 0

      const options = {
        get schema() {
          reads++

          return Schema.String
        },
        codec: {
          envelope: Schema.Struct({ ciphertext: Schema.String }),
          seal: () => Effect.die("unused"),
          open: () => Effect.die("unused")
        }
      }

      const setup = Payload.encrypted(options)
      expect(reads).toBe(0)
      expectSetupFailure(yield* Effect.exit(setup), "invalid-envelope")
      expect(reads).toBe(1)
      expectSetupFailure(yield* Effect.exit(setup), "invalid-envelope")
      expect(reads).toBe(2)
    })
  )

  it.effect("takes fresh execution snapshots while preserving captured methods and their receiver", () =>
    Effect.gen(function* () {
      const mutable = {
        ...codec,
        label: "receiver",
        seal(this: { label: string }, value: string) {
          return Effect.succeed({
            ciphertext: `${this.label}:${value}`,
            fingerprint: "first"
          })
        }
      }

      const options = { schema: Schema.String, codec: mutable }
      const setup = Payload.encrypted(options)
      const first = yield* setup

      mutable.seal = function (value: string) {
        return Effect.succeed({ ciphertext: `changed:${value}`, fingerprint: "second" })
      }

      const second = yield* setup
      expect(first).not.toBe(second)
      expect(first.ast).not.toBe(second.ast)

      expect(yield* Schema.encodeEffect(first)("x")).toEqual({
        ciphertext: "receiver:x",
        fingerprint: "first"
      })

      expect(yield* Schema.encodeEffect(second)("x")).toEqual({
        ciphertext: "changed:x",
        fingerprint: "second"
      })

      mutable.envelope = Payload.protected(Envelope)
      expectSetupFailure(yield* Effect.exit(setup), "nested-encryption")

      expect(yield* Schema.encodeEffect(first)("x")).toEqual({
        ciphertext: "receiver:x",
        fingerprint: "first"
      })

      mutable.envelope = Envelope
      expect(Exit.isSuccess(yield* Effect.exit(setup))).toBe(true)
    })
  )

  it.effect("finishes link registration before success and preserves it through annotations and fields", () =>
    Effect.gen(function* () {
      const encrypted = yield* Payload.encrypted({ schema: Schema.String, codec })
      expect(encryptionBoundary(encrypted.ast)).toBe("registered")
      expect(encryptionBoundary(encrypted.annotate({ title: "copy" }).ast)).toBe("registered")
      expect(encryptionBoundary(encrypted.pipe(Schema.optionalKey).ast)).toBe("registered")

      for (const schema of [
        encrypted,
        Schema.Struct({ value: encrypted.annotate({ title: "copy" }) }),
        Schema.Array(encrypted),
        Schema.Union([Schema.String, encrypted]),
        Payload.protected(Envelope)
      ]) {
        expectSetupFailure(yield* failedSetup(schema), "nested-encryption")
      }

      expectSetupFailure(yield* failedSetup(Schema.String, encrypted), "nested-encryption")
    })
  )

  it.effect("keeps the registered domain encoding links when replaying an optional encrypted field", () =>
    Effect.gen(function* () {
      const encrypted = yield* Payload.encrypted({ schema: Schema.FiniteFromString, codec })
      const payload = Schema.Struct({ value: encrypted.pipe(Schema.optionalKey) })
      const stored = yield* encodeJobPayload(payload, { value: 42 })

      expect(new TextDecoder().decode(stored.semanticProjectionBytes)).toBe(
        '{"data":{"value":null},"protected":{"/value":"stable"}}'
      )

      expect(yield* decodeJobPayload(payload, stored)).toEqual({
        value: 42
      })
    })
  )

  it.effect("uses only the fingerprint of a root-checked encrypted envelope", () =>
    Effect.gen(function* () {
      const checkedEnvelope = Envelope.check(
        Schema.makeFilter((value: typeof Envelope.Type) => value.ciphertext.startsWith("sealed-"))
      )

      let seals = 0
      let opens = 0

      const encrypted = yield* Payload.encrypted({
        schema: Schema.String,
        codec: {
          envelope: checkedEnvelope,
          seal: () => Effect.succeed({ ciphertext: `sealed-${++seals}`, fingerprint: "stable" }),
          open: () => {
            opens++

            return Effect.succeed("fixture")
          }
        }
      })

      const first = yield* encodeJobPayload(encrypted, "fixture")
      const replay = yield* encodeJobPayload(encrypted, "fixture")
      expect(first.payloadBytes).not.toEqual(replay.payloadBytes)

      expect(new TextDecoder().decode(first.semanticProjectionBytes)).toBe(
        '{"data":null,"protected":{"":"stable"}}'
      )

      expect(replay.semanticProjectionBytes).toEqual(first.semanticProjectionBytes)
      expect(yield* decodeJobPayload(encrypted, replay)).toBe("fixture")

      const invalid = {
        ...replay,
        payloadBytes: new TextEncoder().encode('{"ciphertext":"invalid","fingerprint":"stable"}')
      }

      expect(yield* Effect.flip(decodeJobPayload(encrypted, invalid))).toMatchObject({
        _tag: "JobPayloadCodecError",
        reason: "invalid-schema"
      })

      expect(opens).toBe(1)
    })
  )

  it.effect("rejects additional encoding links outside the registered encryption boundary", () =>
    Effect.gen(function* () {
      const encrypted = yield* Payload.encrypted({ schema: Schema.String, codec })

      const composed = Schema.String.pipe(
        Schema.decodeTo(encrypted, {
          decode: SchemaGetter.transform((value) => ({
            ciphertext: value,
            fingerprint: "stable"
          })),
          encode: SchemaGetter.transform((value) => value.ciphertext)
        })
      )

      const definition = Job.make("encrypted-composition", {
        input: Schema.Struct({ value: composed })
      })

      const definitionExit = yield* Effect.exit(
        Effect.void.pipe(Effect.provide(Jobs.client(definition).pipe(Layer.provide(TestJobs.layer))))
      )

      const codecExit = yield* Effect.exit(encodeJobPayload(composed, "fixture"))

      expect(definitionExit).toMatchObject({
        _tag: "Failure",
        cause: {
          reasons: [
            {
              _tag: "Fail",
              error: {
                _tag: "Invalid",
                field: "input.schema"
              }
            }
          ]
        }
      })

      expect(codecExit).toMatchObject({
        _tag: "Failure",
        cause: {
          reasons: [
            {
              _tag: "Fail",
              error: { _tag: "JobPayloadCodecError", reason: "invalid-schema" }
            }
          ]
        }
      })

      expectSetupFailure(yield* failedSetup(composed), "nested-encryption")
    })
  )

  it.effect("rejects unsupported envelopes and suspended domains without evaluating recursion", () =>
    Effect.gen(function* () {
      let suspended = 0

      const recursive = Schema.suspend(() => {
        suspended++

        return Schema.String
      })

      expectSetupFailure(yield* failedSetup(recursive), "recursive-schema")
      expect(suspended).toBe(0)

      for (const envelope of [
        Schema.String,
        Schema.Struct({ fingerprint: Schema.String.pipe(Schema.optionalKey) }),
        Schema.Struct({ fingerprint: Schema.String, amount: Schema.NumberFromString }),
        Schema.Struct({
          fingerprint: Schema.String,
          values: Schema.Tuple([Schema.String])
        }),
        Schema.Struct({
          fingerprint: Schema.String,
          values: Schema.Record(Schema.String, Schema.String)
        })
      ]) {
        expectSetupFailure(yield* failedSetup(Schema.String, envelope), "invalid-envelope")
      }
    })
  )

  for (const [label, envelope] of [
    ["required bigint fingerprint", Schema.Struct({ fingerprint: Schema.BigInt })],
    [
      "nested union with only non-JSON variants",
      Schema.Struct({
        fingerprint: Schema.String,
        metadata: Schema.Struct({
          value: Schema.Union([Schema.Literal(1n), Schema.Symbol])
        })
      })
    ],
    ["required undefined field", Schema.Struct({ fingerprint: Schema.String, value: Schema.Undefined })]
  ] as const) {
    it.effect(`rejects an envelope with ${label} during lazy setup`, () =>
      Effect.gen(function* () {
        expectSetupFailure(yield* failedSetup(Schema.String, envelope), "invalid-envelope")
      })
    )
  }

  it.effect("allows JSON branches, omitted optional fields and runtime-validated values", () =>
    Effect.gen(function* () {
      const envelope = Schema.Struct({
        fingerprint: Schema.Union([Schema.String, Schema.BigInt]),
        optional: Schema.String.pipe(Schema.optional),
        metadata: Schema.Unknown,
        items: Schema.Array(Schema.BigInt)
      })

      const encrypted = yield* Payload.encrypted({
        schema: Schema.Boolean,
        codec: {
          envelope,
          seal: (valid) =>
            Effect.succeed({
              fingerprint: "stable",
              metadata: valid ? 1 : 1n,
              items: []
            }),
          open: (value) => Effect.succeed(value.metadata === 1)
        }
      })

      const stored = yield* encodeJobPayload(encrypted, true)

      expect(new TextDecoder().decode(stored.payloadBytes)).toBe(
        '{"fingerprint":"stable","items":[],"metadata":1}'
      )

      expect(yield* decodeJobPayload(encrypted, stored)).toBe(true)
      const rejected = yield* Effect.exit(encodeJobPayload(encrypted, false))

      expect(rejected).toMatchObject({
        _tag: "Failure",
        cause: {
          reasons: [
            {
              _tag: "Fail",
              error: { _tag: "JobPayloadCodecError", reason: "invalid-json-value" }
            }
          ]
        }
      })
    })
  )

  it.effect("uses fresh ancestor state for shared AST nodes and repeated executions", () =>
    Effect.gen(function* () {
      const shared = Schema.Struct({ value: Schema.String })

      const setup = Payload.encrypted({
        schema: Schema.Struct({ first: shared, second: shared }),
        codec: {
          envelope: Envelope,
          seal: () => Effect.die("unused"),
          open: () => Effect.die("unused")
        }
      })

      expect(Exit.isSuccess(yield* Effect.exit(setup))).toBe(true)
      expect(Exit.isSuccess(yield* Effect.exit(setup))).toBe(true)
    })
  )

  it.effect("constructs without key lookup and leaves services to encoding and decoding", () =>
    Effect.gen(function* () {
      class Keys extends Context.Service<Keys, { readonly prefix: string }>()("setup/Keys") {}
      let operations = 0

      const configured = {
        envelope: Envelope,
        seal: (value: string) =>
          Effect.map(Keys, (keys) => {
            operations++

            return { ciphertext: `${keys.prefix}${value}`, fingerprint: "stable" }
          }),
        open: (value: typeof Envelope.Type) =>
          Effect.map(Keys, (keys) => {
            operations++

            return value.ciphertext.slice(keys.prefix.length)
          })
      }

      const encrypted = yield* Payload.encrypted({ schema: Schema.String, codec: configured })
      expect(operations).toBe(0)
      const keys = Layer.succeed(Keys, { prefix: "sealed:" })
      const artifact = yield* encodeJobPayload(encrypted, "domain").pipe(Effect.provide(keys))

      expect(new TextDecoder().decode(artifact.payloadBytes)).toBe(
        '{"ciphertext":"sealed:domain","fingerprint":"stable"}'
      )

      expect(yield* decodeJobPayload(encrypted, artifact).pipe(Effect.provide(keys))).toBe("domain")

      expect(operations).toBe(2)
    })
  )
})
