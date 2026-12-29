import assert from "node:assert/strict"
import { it } from "@effect/vitest"
import { Cause, Context, Effect, Schema, SchemaGetter } from "effect"
import { Payload as JobPayload } from "../../../src/index.js"
import { JobPayloadCodecError, type EncodedJobPayload } from "../../../src/internal/codec/Artifact.js"
import { decodeJobPayload, encodeJobPayload } from "../../../src/JobPayloadCodec.js"

const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes)
const bytes = (value: string) => new TextEncoder().encode(value)

const artifact = (payload: string, projection = `{"data":${payload},"protected":{}}`): EncodedJobPayload => ({
  formatVersion: 1,
  payloadBytes: bytes(payload),
  semanticProjectionBytes: bytes(projection)
})

function* failure<A>(effect: Effect.Effect<A, JobPayloadCodecError>, reason: JobPayloadCodecError["reason"]) {
  const result = yield* Effect.result(effect)
  assert.equal(result._tag, "Failure")
  const error = result.failure
  assert.ok(error instanceof JobPayloadCodecError)
  assert.equal(error.reason, reason)
  assert.equal(JSON.stringify(error).includes("PRIVATE"), false)
  assert.equal(String(error).includes("PRIVATE"), false)
}

const Protected = JobPayload.protected(
  Schema.Struct({
    ciphertext: Schema.String,
    fingerprint: Schema.Struct({ keyId: Schema.String, value: Schema.String })
  })
)

const protectedValue = (ciphertext = "random-one", value = "stable") => ({
  ciphertext,
  fingerprint: { keyId: "fingerprint-key", value }
})

it.effect(
  "emits exact canonical golden bytes, locale-independent keys, finite fractions and array order",
  () =>
    Effect.gen(function* () {
      const a = yield* encodeJobPayload(Schema.Unknown, { z: 1.5, a: [true, null, -0], Z: "é" })
      const b = yield* encodeJobPayload(Schema.Unknown, { Z: "é", a: [true, null, 0], z: 1.5 })
      assert.equal(a.formatVersion, 1)
      assert.equal(text(a.payloadBytes), '{"Z":"é","a":[true,null,0],"z":1.5}')
      assert.deepEqual(a.payloadBytes, b.payloadBytes)

      assert.equal(
        text(a.semanticProjectionBytes),
        '{"data":{"Z":"é","a":[true,null,0],"z":1.5},"protected":{}}'
      )

      assert.notEqual(a.payloadBytes, a.semanticProjectionBytes)

      assert.deepEqual(yield* decodeJobPayload(Schema.Unknown, a), {
        Z: "é",
        a: [true, null, 0],
        z: 1.5
      })

      const reversed = yield* encodeJobPayload(Schema.Unknown, { Z: "é", a: [null, true, 0], z: 1.5 })

      assert.notDeepEqual(a.semanticProjectionBytes, reversed.semanticProjectionBytes)

      for (const value of [Number.MAX_VALUE, Number.MIN_VALUE, Number.MAX_SAFE_INTEGER + 1]) {
        const encoded = yield* encodeJobPayload(Schema.Number, value)
        assert.equal(yield* decodeJobPayload(Schema.Number, encoded), value)
      }
    })
)

it.effect("validates the canonical zero against encoded-side checks before returning bytes", () =>
  Effect.gen(function* () {
    const checked: Array<number> = []

    const NegativeZero = Schema.Finite.check(
      Schema.makeFilter((value) => {
        checked.push(value)

        return Object.is(value, -0)
      })
    )

    const Payload = NegativeZero.pipe(
      Schema.decodeTo(Schema.String, {
        decode: SchemaGetter.transform(() => "domain"),
        encode: SchemaGetter.transform(() => -0)
      })
    )

    const encode = Schema.encodeEffect(Payload)
    assert.equal(yield* encode("domain"), -0)
    checked.length = 0

    const exit = yield* Effect.exit(encodeJobPayload(Payload, "domain"))
    assert.deepEqual(checked, [-0, 0])
    assert.ok(exit._tag === "Failure")
    assert.equal(exit.cause.reasons.length, 1)
    const reason = exit.cause.reasons[0]
    assert(reason)
    assert.ok(Cause.isFailReason(reason))
    assert.ok(reason.error instanceof JobPayloadCodecError)
    assert.equal(reason.error.reason, "invalid-schema")
  })
)

it.effect("projects the branch selected by the persisted zero, with nonzero as a control", () =>
  Effect.gen(function* () {
    const Envelope = Schema.Struct({
      ciphertext: Schema.String,
      fingerprint: Schema.String
    })

    const Payload = Schema.Union([
      Schema.Struct({
        amount: Schema.Finite.check(Schema.makeFilter((value) => !Object.is(value, 0))),
        value: Envelope
      }),
      Schema.Struct({ amount: Schema.Finite, value: JobPayload.protected(Envelope) })
    ])

    const value = { ciphertext: "fixture", fingerprint: "stable" }
    const canonicalZero = yield* encodeJobPayload(Payload, { amount: 0, value })
    const rounded = yield* encodeJobPayload(Payload, { amount: -0, value })

    assert.equal(
      text(rounded.payloadBytes),
      '{"amount":0,"value":{"ciphertext":"fixture","fingerprint":"stable"}}'
    )

    assert.equal(
      text(rounded.semanticProjectionBytes),
      '{"data":{"amount":0,"value":null},"protected":{"/value":"stable"}}'
    )

    assert.deepEqual(rounded, canonicalZero)

    assert.deepEqual(yield* decodeJobPayload(Payload, rounded), {
      amount: 0,
      value
    })

    const nonzero = yield* encodeJobPayload(Payload, { amount: 1, value })

    assert.equal(
      text(nonzero.semanticProjectionBytes),
      '{"data":{"amount":1,"value":{"ciphertext":"fixture","fingerprint":"stable"}},"protected":{}}'
    )
  })
)

it.effect(
  "projects selected Union branches through structs, arrays and optional fields (qualified auth regression)",
  () =>
    Effect.gen(function* () {
      const Item = Schema.Union([
        Schema.Struct({ tag: Schema.Literal("public"), value: Schema.String }),
        Schema.Struct({ tag: Schema.Literal("secret"), value: Protected })
      ])

      const Payload = Schema.Struct({
        items: Schema.Array(Item),
        extra: Protected.pipe(Schema.optionalKey)
      })

      const input = {
        items: [
          { tag: "public" as const, value: "visible" },
          { tag: "secret" as const, value: protectedValue() }
        ] as const
      }

      const a = yield* encodeJobPayload(Payload, input)

      const b = yield* encodeJobPayload(Payload, {
        items: [input.items[0], { tag: "secret", value: protectedValue("random-two") }]
      })

      assert.notDeepEqual(a.payloadBytes, b.payloadBytes)
      assert.deepEqual(a.semanticProjectionBytes, b.semanticProjectionBytes)

      assert.equal(
        text(a.semanticProjectionBytes),
        '{"data":{"items":[{"tag":"public","value":"visible"},{"tag":"secret","value":null}]},"protected":{"/items/1/value":{"keyId":"fingerprint-key","value":"stable"}}}'
      )

      assert.deepEqual(yield* decodeJobPayload(Payload, a), input)

      for (const changed of [
        { ...input, extra: protectedValue() },
        {
          items: [input.items[0], { tag: "secret" as const, value: protectedValue("random-one", "changed") }]
        },
        { items: [{ tag: "public" as const, value: "changed" }, input.items[1]] }
      ]) {
        const encoded = yield* encodeJobPayload(Payload, changed)
        assert.notDeepEqual(a.semanticProjectionBytes, encoded.semanticProjectionBytes)
      }

      const publicOnly = yield* encodeJobPayload(Item, { tag: "public", value: "visible" })

      assert.equal(
        text(publicOnly.semanticProjectionBytes),
        '{"data":{"tag":"public","value":"visible"},"protected":{}}'
      )
    })
)

it.effect("rejects overlapping transformed wire branches that disagree about protection", () =>
  Effect.gen(function* () {
    const Private = Schema.Struct({
      tag: Schema.String.pipe(Schema.decodeTo(Schema.Literal("private"))),
      value: Protected
    })

    const Public = Schema.Struct({
      tag: Schema.Literal("public"),
      value: Schema.Struct(Protected.fields)
    })

    const payload = { tag: "public" as const, value: protectedValue("PRIVATE value") }
    const choice = Schema.Union([Private, Public])

    for (const schema of [choice, Schema.Union([Public, Private])]) {
      yield* failure(encodeJobPayload(schema, payload), "invalid-schema")
    }

    const nested = Schema.Array(Schema.Struct({ value: choice.pipe(Schema.optionalKey) }))
    yield* failure(encodeJobPayload(nested, [{}, { value: payload }]), "invalid-schema")

    const ambiguousArtifact = artifact(
      '{"tag":"public","value":{"ciphertext":"PRIVATE value","fingerprint":{"keyId":"fingerprint-key","value":"stable"}}}',
      '{"data":{"tag":"public","value":null},"protected":{"/value":{"keyId":"fingerprint-key","value":"stable"}}}'
    )

    yield* failure(decodeJobPayload(choice, ambiguousArtifact), "invalid-schema")
  })
)

it.effect("keeps overlapping transformed wire branches with the same protection replayable", () =>
  Effect.gen(function* () {
    const schema = Schema.Array(
      Schema.Union([
        Schema.Struct({
          tag: Schema.String.pipe(Schema.decodeTo(Schema.Literal("first"))),
          value: Protected
        }),
        Schema.Struct({ tag: Schema.Literal("second"), value: Protected })
      ])
    )

    const input = Array.from({ length: 16 }, () => ({
      tag: "second" as const,
      value: protectedValue()
    }))

    const first = yield* encodeJobPayload(schema, input)

    const replay = yield* encodeJobPayload(
      schema,
      input.map((item) => ({ ...item, value: protectedValue("random-two") }))
    )

    assert.notDeepEqual(first.payloadBytes, replay.payloadBytes)
    assert.deepEqual(first.semanticProjectionBytes, replay.semanticProjectionBytes)
    assert.deepEqual(yield* decodeJobPayload(schema, first), input)
  })
)

it.effect("preserves defects from an additional wire branch during projection", () =>
  Effect.gen(function* () {
    const defect = new Error("wire branch check defect")
    const Selected = Schema.Struct({ tag: Schema.Literal("selected"), value: Protected })

    const Alternative = Schema.Struct({
      tag: Schema.String.check(
        Schema.makeFilter(() => {
          throw defect
        })
      ).pipe(Schema.decodeTo(Schema.Literal("alternative"))),
      value: Protected
    })

    const schema = Schema.Union([Selected, Alternative])
    const input = { tag: "selected" as const, value: protectedValue() }
    const retained = yield* encodeJobPayload(Selected, input)

    for (const exit of [
      yield* Effect.exit(encodeJobPayload(schema, input)),
      yield* Effect.exit(decodeJobPayload(schema, retained))
    ]) {
      assert.equal(exit._tag, "Failure")
      assert.equal(exit.cause.reasons.length, 1)
      const reason = exit.cause.reasons[0]
      assert(reason)
      assert(Cause.isDieReason(reason))
      assert.equal(reason.defect, defect)
    }
  })
)

it.effect("keeps a root-checked protection marker when a child changes representation", () =>
  Effect.gen(function* () {
    const checked = JobPayload.protected(
      Schema.Struct({
        ciphertext: Schema.String,
        fingerprint: Schema.FiniteFromString
      }).check(Schema.makeFilter((value: { readonly fingerprint: number }) => value.fingerprint > 0))
    )

    const retained = artifact(
      '{"ciphertext":"sealed","fingerprint":"1.5"}',
      '{"data":null,"protected":{"":"1.5"}}'
    )

    const input = { ciphertext: "sealed", fingerprint: 1.5 }
    assert.deepEqual(yield* encodeJobPayload(checked, input), retained)
    assert.deepEqual(yield* decodeJobPayload(checked, retained), input)

    yield* failure(
      decodeJobPayload(checked, artifact('{"ciphertext":"sealed","fingerprint":"1.5"}')),
      "projection-mismatch"
    )

    yield* failure(encodeJobPayload(checked, { ...input, fingerprint: -1 }), "invalid-schema")
  })
)

it.effect("preserves ordered protection for identity unions checked at the union or member", () =>
  Effect.gen(function* () {
    const Public = Schema.Struct(Protected.fields)
    const check = Schema.makeFilter((value: typeof Protected.Type) => value.ciphertext.length > 0)

    const retained = artifact(
      '{"ciphertext":"random-one","fingerprint":{"keyId":"fingerprint-key","value":"stable"}}',
      '{"data":null,"protected":{"":{"keyId":"fingerprint-key","value":"stable"}}}'
    )

    for (const schema of [
      Schema.Union([Protected, Public]).check(check),
      Schema.Union([Protected.check(check), Public])
    ]) {
      const first = yield* encodeJobPayload(schema, protectedValue())
      const replay = yield* encodeJobPayload(schema, protectedValue("random-two"))
      assert.deepEqual(first, retained)
      assert.notDeepEqual(first.payloadBytes, replay.payloadBytes)
      assert.deepEqual(replay.semanticProjectionBytes, retained.semanticProjectionBytes)
      assert.deepEqual(yield* decodeJobPayload(schema, retained), protectedValue())
    }
  })
)

it.effect(
  "requires own canonical fingerprints, ignores all other protected bytes, and escapes schema paths",
  () =>
    Effect.gen(function* () {
      const P = JobPayload.protected(Schema.Unknown)

      for (const fingerprint of [undefined, NaN, Infinity, 1n, new Date(), "\ud800"]) {
        yield* failure(encodeJobPayload(P, { fingerprint, ciphertext: "PRIVATE" }), "invalid-json-value")
      }

      yield* failure(encodeJobPayload(P, { ciphertext: "PRIVATE" }), "invalid-protected-value")
      const inherited: unknown = Object.create({ fingerprint: "stable" })
      yield* failure(encodeJobPayload(P, inherited), "invalid-protected-value")
      let accessed = false

      const exotic: unknown = Object.defineProperty(Object.create({}), "fingerprint", {
        enumerable: true,
        get: () => {
          accessed = true

          return "PRIVATE"
        }
      })

      yield* failure(encodeJobPayload(P, exotic), "invalid-json-value")
      assert.equal(accessed, false)
      const Payload = Schema.Struct({ "a~/b": P })

      const a = yield* encodeJobPayload(Payload, {
        "a~/b": { fingerprint: { z: 1.5, a: true }, arbitrary: "one" }
      })

      const b = yield* encodeJobPayload(Payload, {
        "a~/b": { fingerprint: { a: true, z: 1.5 }, arbitrary: { other: "two" } }
      })

      assert.deepEqual(a.semanticProjectionBytes, b.semanticProjectionBytes)

      assert.equal(
        text(a.semanticProjectionBytes),
        '{"data":{"a~/b":null},"protected":{"/a~0~1b":{"a":true,"z":1.5}}}'
      )

      yield* failure(
        encodeJobPayload(Protected, {
          ciphertext: "PRIVATE",
          // @ts-expect-error A numeric fingerprint value violates the protected schema.
          fingerprint: { keyId: "x", value: 3 }
        }),
        "invalid-schema"
      )
    })
)

it.effect("separates protected metadata from public JSON at root, struct, array and optional positions", () =>
  Effect.gen(function* () {
    const Secret = JobPayload.protected(
      Schema.Struct({ ciphertext: Schema.String, fingerprint: Schema.String })
    )

    // Disjoint from Secret; Unknown also exercises nested arbitrary application keys.
    const Choice = Schema.Union([
      Secret,
      Schema.Struct({ $protected: Schema.Unknown }),
      Schema.Struct({ data: Schema.Unknown, protected: Schema.Unknown }),
      Schema.Null
    ])

    const secret = { ciphertext: "one", fingerprint: "stable" }

    const wrappers = [
      { schema: Choice, wrap: (value: typeof Choice.Type) => value, path: "" },
      {
        schema: Schema.Struct({ value: Choice }),
        wrap: (value: typeof Choice.Type) => ({ value }),
        path: "/value"
      },
      { schema: Schema.Array(Choice), wrap: (value: typeof Choice.Type) => [value], path: "/0" },
      {
        schema: Schema.Struct({ value: Choice.pipe(Schema.optionalKey) }),
        wrap: (value: typeof Choice.Type) => ({ value }),
        path: "/value"
      }
    ]

    for (const { schema, wrap, path } of wrappers) {
      const first = yield* encodeJobPayload(schema, wrap(secret))

      const rotated = yield* encodeJobPayload(schema, wrap({ ...secret, ciphertext: "two" }))

      assert.deepEqual(first.semanticProjectionBytes, rotated.semanticProjectionBytes)

      for (const value of [
        { $protected: { path, fingerprint: "stable" } },
        { data: null, protected: { [path]: "stable" } },
        null,
        { ...secret, fingerprint: "changed" }
      ]) {
        const input = wrap(value)
        const encoded = yield* encodeJobPayload(schema, input)
        assert.notDeepEqual(first.semanticProjectionBytes, encoded.semanticProjectionBytes)
        assert.deepEqual(yield* decodeJobPayload(schema, encoded), input)
      }

      assert.deepEqual(yield* decodeJobPayload(schema, first), wrap(secret))
      // A fully public Unknown may contain the entire new representation verbatim.
      const imitation: unknown = JSON.parse(text(first.semanticProjectionBytes))
      const publicEncoded = yield* encodeJobPayload(Schema.Unknown, imitation)
      assert.notDeepEqual(first.semanticProjectionBytes, publicEncoded.semanticProjectionBytes)
      assert.deepEqual(yield* decodeJobPayload(Schema.Unknown, publicEncoded), imitation)
    }

    const UnknownChoice = Schema.Union([Secret, Schema.Unknown])
    const protectedEncoded = yield* encodeJobPayload(UnknownChoice, secret)

    for (const value of [
      { $protected: { path: "", fingerprint: "stable" } },
      { data: null, protected: { "": "stable" } }
    ]) {
      const encoded = yield* encodeJobPayload(UnknownChoice, value)
      assert.notDeepEqual(protectedEncoded.semanticProjectionBytes, encoded.semanticProjectionBytes)
      assert.deepEqual(yield* decodeJobPayload(UnknownChoice, encoded), value)
    }
  })
)

it.effect("preserves the original root Union regression oracle and optional marked fields", () =>
  Effect.gen(function* () {
    const Payload = Schema.Union([
      Schema.Struct({ tag: Schema.Literal("public"), value: Schema.String }),
      Schema.Struct({
        tag: Schema.Literal("secret"),
        label: Schema.String,
        value: Protected
      })
    ])

    const input = { tag: "secret" as const, label: "original", value: protectedValue() }
    const encoded = yield* encodeJobPayload(Payload, input)

    const reencrypted = yield* encodeJobPayload(Payload, { ...input, value: protectedValue("random-two") })

    assert.notDeepEqual(encoded.payloadBytes, reencrypted.payloadBytes)
    assert.deepEqual(encoded.semanticProjectionBytes, reencrypted.semanticProjectionBytes)

    assert.equal(
      text(encoded.semanticProjectionBytes),
      '{"data":{"label":"original","tag":"secret","value":null},"protected":{"/value":{"keyId":"fingerprint-key","value":"stable"}}}'
    )

    for (const changed of [
      { ...input, label: "changed" },
      { ...input, value: protectedValue("random-one", "changed") }
    ]) {
      const result = yield* encodeJobPayload(Payload, changed)
      assert.notDeepEqual(encoded.semanticProjectionBytes, result.semanticProjectionBytes)
    }

    const Optional = Schema.Struct({ value: Protected.pipe(Schema.optional) })
    const omitted = yield* encodeJobPayload(Optional, {})
    assert.equal(text(omitted.payloadBytes), "{}")
    const present = yield* encodeJobPayload(Optional, { value: protectedValue() })

    assert.deepEqual(yield* decodeJobPayload(Optional, present), {
      value: protectedValue()
    })

    // Present undefined is not a JSON value: optional means an absent key on wire.
    yield* failure(encodeJobPayload(Optional, { value: undefined }), "invalid-json-value")
  })
)

it.effect(
  "rejects cycles, nonfinite/non-JSON values, arbitrary objects, accessors and excess properties",
  () =>
    Effect.gen(function* () {
      const cyclic: Record<string, unknown> = {}
      cyclic["self"] = cyclic
      const sparse: Array<string> = []
      sparse.length = 1

      const accessor = Object.defineProperty({}, "x", {
        enumerable: true,
        get: () => {
          throw new Error("PRIVATE")
        }
      })

      const hidden = Object.defineProperty({}, "x", { value: "PRIVATE" })
      const symbol = { [Symbol("PRIVATE")]: 1 }
      const toJSON = { toJSON: () => "PRIVATE" }

      for (const value of [
        undefined,
        NaN,
        Infinity,
        -Infinity,
        1n,
        () => 1,
        Symbol(),
        cyclic,
        sparse,
        accessor,
        hidden,
        symbol,
        toJSON,
        new Date(),
        new Map(),
        "\ud800"
      ]) {
        yield* failure(encodeJobPayload(Schema.Unknown, value), "invalid-json-value")
      }

      yield* failure(
        encodeJobPayload(Schema.Struct({ x: Schema.String }), {
          x: "ok",
          // @ts-expect-error The struct must reject this excess field.
          private: "PRIVATE"
        }),
        "invalid-schema"
      )

      class Arbitrary {
        x = "PRIVATE"
      }

      yield* failure(
        encodeJobPayload(Schema.Struct({ x: Schema.String }), new Arbitrary()),
        "invalid-json-value"
      )

      const extraArray = Object.assign(["ok"], { extra: "PRIVATE" })
      yield* failure(encodeJobPayload(Schema.Array(Schema.String), extraArray), "invalid-json-value")
      yield* failure(encodeJobPayload(Schema.Array(Schema.String), sparse), "invalid-json-value")
      const nullPrototype: unknown = Object.assign(Object.create(null), { x: "ok" })
      const encoded = yield* encodeJobPayload(Schema.Unknown, nullPrototype)
      assert.equal(text(encoded.payloadBytes), '{"x":"ok"}')
    })
)

it.effect("enforces precise payload/projection byte, depth, subtree count and UTF-8 path bounds", () =>
  Effect.gen(function* () {
    const PayloadBound = JobPayload.protected(
      Schema.Struct({ ciphertext: Schema.String, fingerprint: Schema.String })
    )

    const payloadOverhead = bytes('{"ciphertext":"","fingerprint":"x"}').length

    const exact = yield* encodeJobPayload(PayloadBound, {
      ciphertext: "x".repeat(65536 - payloadOverhead),
      fingerprint: "x"
    })

    assert.equal(exact.payloadBytes.length, 65536)
    yield* failure(encodeJobPayload(Schema.String, "x".repeat(65535)), "payload-too-large")

    const multi = yield* encodeJobPayload(PayloadBound, {
      ciphertext:
        "é".repeat(Math.floor((65536 - payloadOverhead) / 2)) + "x".repeat((65536 - payloadOverhead) % 2),
      fingerprint: "x"
    })

    assert.equal(multi.payloadBytes.length, 65536)
    yield* failure(encodeJobPayload(Schema.String, "é".repeat(32768)), "payload-too-large")

    const deep = (depth: number) => {
      let value: unknown = null

      for (let i = 0; i < depth; i++) {
        value = [value]
      }

      return value
    }

    const deepest = yield* encodeJobPayload(Schema.Unknown, deep(32))
    yield* decodeJobPayload(Schema.Unknown, deepest)
    yield* failure(encodeJobPayload(Schema.Unknown, deep(33)), "payload-too-deep")
    yield* failure(decodeJobPayload(Schema.Unknown, artifact(JSON.stringify(deep(33)))), "payload-too-deep")
    const ArrayPayload = Schema.Array(Protected)

    const sixteen = yield* encodeJobPayload(
      ArrayPayload,
      Array.from({ length: 16 }, () => protectedValue())
    )

    yield* decodeJobPayload(ArrayPayload, sixteen)

    yield* failure(
      encodeJobPayload(
        ArrayPayload,
        Array.from({ length: 17 }, () => protectedValue())
      ),
      "too-many-protected-subtrees"
    )

    yield* failure(
      decodeJobPayload(
        ArrayPayload,
        artifact(
          JSON.stringify(
            Array.from({ length: 17 }, () => ({
              ciphertext: "a",
              fingerprint: { keyId: "x", value: "x" }
            }))
          )
        )
      ),
      "too-many-protected-subtrees"
    )

    for (const key of ["x".repeat(256), "x".repeat(1023), "é".repeat(511) + "x"]) {
      const S = Schema.Struct({ [key]: Protected })
      const encoded = yield* encodeJobPayload(S, { [key]: protectedValue() })
      yield* decodeJobPayload(S, encoded)
    }

    for (const key of ["x".repeat(1024), "é".repeat(512), "~".repeat(512)]) {
      yield* failure(
        encodeJobPayload(Schema.Struct({ [key]: Protected }), { [key]: protectedValue() }),
        "schema-path-too-long"
      )
    }

    const RootProtected = JobPayload.protected(Schema.Struct({ fingerprint: Schema.String }))
    const overhead = bytes('{"data":null,"protected":{"":""}}').length

    const projected = yield* encodeJobPayload(RootProtected, { fingerprint: "x".repeat(65536 - overhead) })

    assert.equal(projected.semanticProjectionBytes.length, 65536)
    yield* decodeJobPayload(RootProtected, projected)
    const publicOverhead = bytes('{"data":"","protected":{}}').length

    const publicExact = yield* encodeJobPayload(Schema.String, "x".repeat(65536 - publicOverhead))

    assert.equal(publicExact.semanticProjectionBytes.length, 65536)

    yield* failure(
      encodeJobPayload(Schema.String, "x".repeat(65537 - publicOverhead)),
      "projection-too-large"
    )

    yield* failure(
      encodeJobPayload(RootProtected, { fingerprint: "x".repeat(65537 - overhead) }),
      "projection-too-large"
    )
  })
)

it.effect("rejects malformed, noncanonical, invalid schema and inconsistent decode artifacts", () =>
  Effect.gen(function* () {
    for (const payload of [
      "{",
      "undefined",
      "NaN",
      '{"x":1,"x":2}',
      ' {"x":1}',
      '{"z":1,"a":2}',
      '"\\ud800"',
      "\ufeffnull",
      "1e999",
      "-0"
    ]) {
      const reason =
        payload === "1e999" || payload === '"\\ud800"' ? "invalid-json-value" : "invalid-encoding"

      yield* failure(decodeJobPayload(Schema.Unknown, artifact(payload)), reason)
    }

    yield* failure(
      decodeJobPayload(Schema.Unknown, {
        ...artifact("null"),
        payloadBytes: new Uint8Array([0xff])
      }),
      "invalid-encoding"
    )

    yield* failure(
      // @ts-expect-error Only version 1 is supported; exercise rejection of future versions.
      decodeJobPayload(Schema.Unknown, { ...artifact("null"), formatVersion: 2 }),
      "invalid-encoding"
    )

    yield* failure(
      decodeJobPayload(Schema.Unknown, {
        ...artifact("null"),
        payloadBytes: new Uint8Array(65537)
      }),
      "payload-too-large"
    )

    yield* failure(
      decodeJobPayload(Schema.Unknown, {
        ...artifact("null"),
        semanticProjectionBytes: new Uint8Array(65537)
      }),
      "projection-too-large"
    )

    yield* failure(decodeJobPayload(Schema.String, artifact("42")), "invalid-schema")

    yield* failure(
      decodeJobPayload(Schema.Struct({ x: Schema.String }), artifact('{"extra":"PRIVATE","x":"ok"}')),
      "invalid-schema"
    )

    yield* failure(decodeJobPayload(Schema.Unknown, artifact("null", "true")), "projection-mismatch")
    yield* failure(decodeJobPayload(Schema.Unknown, artifact("null", "{")), "invalid-encoding")
    const encoded = yield* encodeJobPayload(Protected, protectedValue())

    yield* failure(
      decodeJobPayload(Protected, {
        ...encoded,
        semanticProjectionBytes: encoded.payloadBytes
      }),
      "projection-mismatch"
    )

    yield* failure(
      decodeJobPayload(JobPayload.protected(Schema.Unknown), artifact('{"ciphertext":"PRIVATE"}')),
      "invalid-protected-value"
    )

    const path = "x".repeat(1024)

    const pathPayload = JSON.stringify({
      [path]: { ciphertext: "a", fingerprint: { keyId: "x", value: "x" } }
    })

    yield* failure(
      decodeJobPayload(Schema.Struct({ [path]: Protected }), artifact(pathPayload)),
      "schema-path-too-long"
    )
  })
)

it.effect("does not invoke domain decoding when projection or encoded schema is invalid", () =>
  Effect.gen(function* () {
    let decoded = 0

    const Payload = Schema.String.pipe(
      Schema.decodeTo(Schema.String, {
        decode: SchemaGetter.transform((value) => {
          decoded++

          return value
        }),
        encode: SchemaGetter.transform((value) => value)
      })
    )

    yield* failure(decodeJobPayload(Payload, artifact('"PRIVATE"', '"mismatch"')), "projection-mismatch")
    yield* failure(decodeJobPayload(Payload, artifact("42")), "invalid-schema")
    assert.equal(decoded, 0)
    assert.equal(yield* decodeJobPayload(Payload, artifact('"valid"')), "valid")
    assert.equal(decoded, 1)
  })
)

it.effect("persists validated encoded domain transforms, explicitly rejects unsupported mappings", () =>
  Effect.gen(function* () {
    const Payload = Schema.Struct({ amount: Schema.NumberFromString })
    const encoded = yield* encodeJobPayload(Payload, { amount: 1.5 })
    assert.equal(text(encoded.payloadBytes), '{"amount":"1.5"}')

    assert.deepEqual(yield* decodeJobPayload(Payload, encoded), {
      amount: 1.5
    })

    for (const value of [NaN, Infinity, -Infinity]) {
      yield* failure(encodeJobPayload(Schema.NumberFromString, value), "invalid-json-value")

      yield* failure(
        decodeJobPayload(Schema.NumberFromString, artifact(JSON.stringify(String(value)))),
        "invalid-json-value"
      )
    }

    const DatePayload = Schema.Struct({ date: Schema.DateFromString })
    const bigint = 9007199254740993n
    const bigintEncoded = yield* encodeJobPayload(Schema.BigIntFromString, bigint)
    assert.equal(text(bigintEncoded.payloadBytes), '"9007199254740993"')
    assert.equal(yield* decodeJobPayload(Schema.BigIntFromString, bigintEncoded), bigint)
    const date = new Date("2026-10-04T00:00:00.000Z")
    const dateEncoded = yield* encodeJobPayload(DatePayload, { date })

    assert.deepEqual(yield* decodeJobPayload(DatePayload, dateEncoded), {
      date
    })

    const TransformedFingerprint = JobPayload.protected(
      Schema.Struct({ ciphertext: Schema.String, fingerprint: Schema.NumberFromString })
    )

    const transformed = yield* encodeJobPayload(TransformedFingerprint, {
      ciphertext: "random",
      fingerprint: 1.5
    })

    assert.equal(text(transformed.semanticProjectionBytes), '{"data":null,"protected":{"":"1.5"}}')

    assert.deepEqual(yield* decodeJobPayload(TransformedFingerprint, transformed), {
      ciphertext: "random",
      fingerprint: 1.5
    })

    const transform = Schema.String.pipe(
      Schema.decodeTo(Protected, {
        decode: SchemaGetter.transform(() => protectedValue()),
        encode: SchemaGetter.transform(() => "PRIVATE")
      })
    )

    const recursive = Schema.suspend(() => Schema.Struct({ value: Protected }))

    for (const schema of [
      Schema.Tuple([Protected]),
      recursive,
      transform,
      JobPayload.protected(Schema.NumberFromString),
      Schema.Record(Schema.String, Protected),
      Schema.declare((value): value is object => typeof value === "object")
    ]) {
      yield* failure(encodeJobPayload(schema, {}), "invalid-schema")
      yield* failure(decodeJobPayload(schema, artifact("{}")), "invalid-schema")
    }
  })
)

class Encoding extends Context.Service<Encoding, { readonly prefix: string }>()("tests/codec/Encoding") {}
class Decoding extends Context.Service<Decoding, { readonly prefix: string }>()("tests/codec/Decoding") {}

const Serviced = Schema.String.pipe(
  Schema.decodeTo(Schema.Number, {
    decode: SchemaGetter.transformEffect((value) =>
      Effect.gen(function* () {
        const { prefix } = yield* Decoding

        return Number(value.slice(prefix.length))
      })
    ),
    encode: SchemaGetter.transformEffect((value) =>
      Effect.gen(function* () {
        const { prefix } = yield* Encoding

        return `${prefix}${value}`
      })
    )
  })
)

it.effect("propagates separate runtime services and snapshots artifacts before application yields", () =>
  Effect.gen(function* () {
    const encoded = yield* encodeJobPayload(Serviced, 1.5).pipe(
      Effect.provideService(Encoding, { prefix: "n:" })
    )

    assert.equal(text(encoded.payloadBytes), '"n:1.5"')

    assert.equal(
      yield* decodeJobPayload(Serviced, encoded).pipe(Effect.provideService(Decoding, { prefix: "n:" })),
      1.5
    )

    const Snapshot = Schema.String.pipe(
      Schema.decodeTo(Schema.String, {
        decode: SchemaGetter.transformEffect((value) =>
          Effect.sync(() => {
            encoded.payloadBytes.fill(0)
            encoded.semanticProjectionBytes.fill(0)

            return value
          })
        ),
        encode: SchemaGetter.transform((value) => value)
      })
    )

    assert.equal(yield* decodeJobPayload(Snapshot, encoded), "n:1.5")
    const first = yield* encodeJobPayload(Schema.Unknown, { value: "before" })
    first.payloadBytes.fill(0)
    assert.equal(text(first.semanticProjectionBytes), '{"data":{"value":"before"},"protected":{}}')
    const next = yield* encodeJobPayload(Schema.Unknown, { value: "before" })
    assert.equal(text(next.payloadBytes), '{"value":"before"}')
  })
)

it.effect("checks the runtime array index in both codec directions", () =>
  Effect.gen(function* () {
    const key = "x".repeat(1021)
    const item = { [key]: "value" }
    const schema = Schema.Array(Schema.Struct({ [key]: Schema.String }))
    const boundary = Array.from({ length: 10 }, () => item)
    const encoded = yield* encodeJobPayload(schema, boundary)
    assert.deepEqual(yield* decodeJobPayload(schema, encoded), boundary)

    const overlong = [...boundary, item]
    yield* failure(encodeJobPayload(schema, overlong), "schema-path-too-long")
    yield* failure(decodeJobPayload(schema, artifact(JSON.stringify(overlong))), "schema-path-too-long")
  })
)
