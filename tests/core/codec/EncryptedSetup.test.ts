import { describe, expect, it } from "@effect/vitest"
import * as Array from "effect/Array"
import * as Cause from "effect/Cause"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Layer from "effect/Layer"
import * as Match from "effect/Match"
import * as MutableRef from "effect/MutableRef"
import * as Schema from "effect/Schema"
import * as SchemaGetter from "effect/SchemaGetter"
import * as String from "effect/String"
import { Job, Jobs, Payload } from "../../../src/index.ts"
import { encryptionBoundary } from "../../../src/internal/codec/EncryptedBoundary.ts"
import { decodeJobPayload, encodeJobPayload } from "../../../src/JobPayloadCodec.ts"
import * as TestJobs from "../../../src/TestJobs.ts"

const Envelope = Schema.Struct({ ciphertext: Schema.String, fingerprint: Schema.String })

const seal: (typeof codec)["seal"] = (value) => Effect.succeed({ ciphertext: value, fingerprint: "stable" })

const open: (typeof codec)["open"] = (value) => Effect.succeed(value.ciphertext)

const codec: Payload.EncryptionCodec<string, typeof Envelope> = {
  envelope: Envelope,
  seal,
  open
}

const setupExit = (schema: Schema.Top, envelope: Schema.Codec<unknown> = Envelope) =>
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

  Exit.match(exit, {
    onSuccess: () => undefined,
    onFailure: (cause) => {
      expect(cause.reasons).toHaveLength(1)

      expect(cause.reasons[0]).toMatchObject({
        _tag: "Fail",
        error: { _tag: "InvalidEncryptedSchema", reason }
      })

      expect(Cause.hasDies(cause)).toBe(false)
    }
  })
}

describe("lazy encrypted schema setup", () => {
  it.effect("walks deeply nested domain and envelope schemas without overflowing the call stack", () =>
    Effect.gen(function* () {
      const leaf: Schema.Codec<unknown> = Schema.String
      const deep = Array.reduce(Array.range(1, 1500), leaf, (item) => Schema.Array(item))
      const nested = Schema.Struct({ fingerprint: Schema.String, items: deep })
      expect(Exit.isSuccess(yield* setupExit(deep, nested))).toBe(true)
      expectSetupFailure(yield* setupExit(deep, Schema.Struct({ items: deep })), "invalid-envelope")
    })
  )

  it.effect("reads options only on execution and reports invalid envelopes as typed failures", () =>
    Effect.gen(function* () {
      const reads = MutableRef.make(0)

      const unusedSeal = () => Effect.die("unused")

      const unusedOpen = () => Effect.die("unused")

      const options = {
        get schema() {
          MutableRef.increment(reads)

          return Schema.String
        },
        codec: {
          envelope: Schema.Struct({ ciphertext: Schema.String }),
          seal: unusedSeal,
          open: unusedOpen
        }
      }

      const setup = Payload.encrypted(options)
      expect(MutableRef.get(reads)).toBe(0)
      expectSetupFailure(yield* Effect.exit(setup), "invalid-envelope")
      expect(MutableRef.get(reads)).toBe(1)
      expectSetupFailure(yield* Effect.exit(setup), "invalid-envelope")
      expect(MutableRef.get(reads)).toBe(2)
    })
  )

  it.effect("takes fresh execution snapshots while preserving captured methods and their receiver", () =>
    Effect.gen(function* () {
      const envelope = MutableRef.make(Envelope)

      const seal = MutableRef.make(function (this: { label: string }, value: string) {
        return Effect.succeed({
          ciphertext: `${this.label}:${value}`,
          fingerprint: "first"
        })
      })

      const mutable = {
        ...codec,
        label: "receiver",
        get seal() {
          return MutableRef.get(seal)
        },
        get envelope() {
          return MutableRef.get(envelope)
        }
      }

      const options = { schema: Schema.String, codec: mutable }
      const setup = Payload.encrypted(options)
      const first = yield* setup

      MutableRef.set(seal, function (value: string) {
        return Effect.succeed({ ciphertext: `changed:${value}`, fingerprint: "second" })
      })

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

      MutableRef.set(envelope, Payload.protected(Envelope))
      expectSetupFailure(yield* Effect.exit(setup), "nested-encryption")

      expect(yield* Schema.encodeEffect(first)("x")).toEqual({
        ciphertext: "receiver:x",
        fingerprint: "first"
      })

      MutableRef.set(envelope, Envelope)
      expect(Exit.isSuccess(yield* Effect.exit(setup))).toBe(true)
    })
  )

  it.effect("finishes link registration before success and preserves it through annotations and fields", () =>
    Effect.gen(function* () {
      const encrypted = yield* Payload.encrypted({ schema: Schema.String, codec })
      expect(encryptionBoundary(encrypted.ast)).toBe("registered")
      expect(encryptionBoundary(encrypted.annotate({ title: "copy" }).ast)).toBe("registered")
      expect(encryptionBoundary(encrypted.pipe(Schema.optionalKey).ast)).toBe("registered")

      yield* Effect.forEach(
        [
          encrypted,
          Schema.Struct({ value: encrypted.annotate({ title: "copy" }) }),
          Schema.Array(encrypted),
          Schema.Union([Schema.String, encrypted]),
          Payload.protected(Envelope)
        ],
        (schema) =>
          Effect.gen(function* () {
            expectSetupFailure(yield* setupExit(schema), "nested-encryption")
          }),
        { discard: true }
      )

      expectSetupFailure(yield* setupExit(Schema.String, encrypted), "nested-encryption")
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
        Schema.makeFilter((value: typeof Envelope.Type) => String.startsWith(value.ciphertext, "sealed-"))
      )

      const seals = MutableRef.make(0)
      const opens = MutableRef.make(0)

      const encrypted = yield* Payload.encrypted({
        schema: Schema.String,
        codec: {
          envelope: checkedEnvelope,
          seal: () =>
            Effect.succeed({
              ciphertext: `sealed-${MutableRef.incrementAndGet(seals)}`,
              fingerprint: "stable"
            }),
          open: () => {
            MutableRef.increment(opens)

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

      expect(MutableRef.get(opens)).toBe(1)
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

      expectSetupFailure(yield* setupExit(composed), "nested-encryption")
    })
  )

  it.effect("rejects unsupported envelopes and suspended domains without evaluating recursion", () =>
    Effect.gen(function* () {
      const suspended = MutableRef.make(0)

      const recursive = Schema.suspend(() => {
        MutableRef.increment(suspended)

        return Schema.String
      })

      expectSetupFailure(yield* setupExit(recursive), "recursive-schema")
      expect(MutableRef.get(suspended)).toBe(0)

      yield* Effect.forEach(
        [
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
        ],
        (envelope) =>
          Effect.gen(function* () {
            expectSetupFailure(yield* setupExit(Schema.String, envelope), "invalid-envelope")
          }),
        { discard: true }
      )
    })
  )

  Array.forEach(
    [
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
    ] as const,
    ([label, envelope]) => {
      it.effect(`rejects an envelope with ${label} during lazy setup`, () =>
        Effect.gen(function* () {
          expectSetupFailure(yield* setupExit(Schema.String, envelope), "invalid-envelope")
        })
      )
    }
  )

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
              metadata: Match.value(valid).pipe(
                Match.when(true, () => 1),
                Match.orElse(() => 1n)
              ),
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
      const operations = MutableRef.make(0)

      const seal = (value: string) =>
        Effect.map(Keys, (keys) => {
          MutableRef.increment(operations)

          return { ciphertext: `${keys.prefix}${value}`, fingerprint: "stable" }
        })

      const open = (value: typeof Envelope.Type) =>
        Effect.map(Keys, (keys) => {
          MutableRef.increment(operations)

          return String.slice(value.ciphertext, keys.prefix.length)
        })

      const configured = {
        envelope: Envelope,
        seal,
        open
      }

      const encrypted = yield* Payload.encrypted({ schema: Schema.String, codec: configured })
      expect(MutableRef.get(operations)).toBe(0)
      const keys = Layer.succeed(Keys, { prefix: "sealed:" })
      const artifact = yield* encodeJobPayload(encrypted, "domain").pipe(Effect.provide(keys))

      expect(new TextDecoder().decode(artifact.payloadBytes)).toBe(
        '{"ciphertext":"sealed:domain","fingerprint":"stable"}'
      )

      expect(yield* decodeJobPayload(encrypted, artifact).pipe(Effect.provide(keys))).toBe("domain")

      expect(MutableRef.get(operations)).toBe(2)
    })
  )
})
