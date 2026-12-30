import { assert, expect, it, vi } from "@effect/vitest"
import * as Arr from "effect/Array"
import * as Cause from "effect/Cause"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Match from "effect/Match"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import * as SchemaGetter from "effect/SchemaGetter"
import * as Str from "effect/String"
import { Payload as JobPayload } from "../../../src/index.ts"
import { JobPayloadCodecError, type EncodedJobPayload } from "../../../src/internal/codec/Artifact.ts"
import { prepareProjection } from "../../../src/internal/codec/ProtectedProjection.ts"
import { decodeJobPayload, encodeJobPayload } from "../../../src/JobPayloadCodec.ts"

const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes)
const bytes = (value: string) => new TextEncoder().encode(value)
const json = Schema.fromJsonString(Schema.Unknown)
const stringify = Schema.encodeEffect(json)
const dateFixture = Schema.decodeEffect(Schema.DateFromString)("2026-10-04T00:00:00.000Z")

const artifact = (payload: string, projection = `{"data":${payload},"protected":{}}`): EncodedJobPayload => ({
  formatVersion: 1,
  payloadBytes: bytes(payload),
  semanticProjectionBytes: bytes(projection)
})

function* failure<A>(effect: Effect.Effect<A, JobPayloadCodecError>, reason: JobPayloadCodecError["reason"]) {
  const result = yield* Effect.result(effect)
  assert(Result.isFailure(result))
  const error = result.failure
  assert.ok(error instanceof JobPayloadCodecError)
  assert.strictEqual(error.reason, reason)
  assert.strictEqual(Str.includes(yield* stringify(error), "PRIVATE"), false)
  assert.strictEqual(Str.includes(String(error), "PRIVATE"), false)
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
      assert.strictEqual(a.formatVersion, 1)
      assert.strictEqual(text(a.payloadBytes), '{"Z":"é","a":[true,null,0],"z":1.5}')
      expect(a.payloadBytes).toStrictEqual(b.payloadBytes)

      assert.strictEqual(
        text(a.semanticProjectionBytes),
        '{"data":{"Z":"é","a":[true,null,0],"z":1.5},"protected":{}}'
      )

      assert.notStrictEqual(a.payloadBytes, a.semanticProjectionBytes)

      expect(yield* decodeJobPayload(Schema.Unknown, a)).toStrictEqual({
        Z: "é",
        a: [true, null, 0],
        z: 1.5
      })

      const reversed = yield* encodeJobPayload(Schema.Unknown, {
        Z: "é",
        a: [null, true, 0],
        z: 1.5
      })

      expect(a.semanticProjectionBytes).not.toStrictEqual(reversed.semanticProjectionBytes)

      yield* Effect.forEach(
        [Number.MAX_VALUE, Number.MIN_VALUE, Number.MAX_SAFE_INTEGER + 1],
        (value) =>
          Effect.gen(function* () {
            const encoded = yield* encodeJobPayload(Schema.Number, value)
            assert.strictEqual(yield* decodeJobPayload(Schema.Number, encoded), value)
          }),
        { discard: true }
      )
    })
)

it.effect("validates the canonical zero against encoded-side checks before returning bytes", () =>
  Effect.gen(function* () {
    const checked = vi.fn((value: number) => Object.is(value, -0))

    const NegativeZero = Schema.Finite.check(Schema.makeFilter((value) => checked(value)))

    const Payload = NegativeZero.pipe(
      Schema.decodeTo(Schema.String, {
        decode: SchemaGetter.transform(() => "domain"),
        encode: SchemaGetter.transform(() => -0)
      })
    )

    const encode = Schema.encodeEffect(Payload)
    expect(yield* encode("domain")).toBe(-0)
    checked.mockClear()

    const exit = yield* Effect.exit(encodeJobPayload(Payload, "domain"))
    expect(checked.mock.calls).toStrictEqual([[-0], [0]])
    assert.ok(Exit.isFailure(exit))
    assert.strictEqual(exit.cause.reasons.length, 1)
    const reason = exit.cause.reasons[0]
    assert(reason)
    assert.ok(Cause.isFailReason(reason))
    assert.ok(reason.error instanceof JobPayloadCodecError)
    assert.strictEqual(reason.error.reason, "invalid-schema")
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

    assert.strictEqual(
      text(rounded.payloadBytes),
      '{"amount":0,"value":{"ciphertext":"fixture","fingerprint":"stable"}}'
    )

    assert.strictEqual(
      text(rounded.semanticProjectionBytes),
      '{"data":{"amount":0,"value":null},"protected":{"/value":"stable"}}'
    )

    expect(rounded).toStrictEqual(canonicalZero)

    expect(yield* decodeJobPayload(Payload, rounded)).toStrictEqual({
      amount: 0,
      value
    })

    const nonzero = yield* encodeJobPayload(Payload, { amount: 1, value })

    assert.strictEqual(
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

      expect(a.payloadBytes).not.toStrictEqual(b.payloadBytes)
      expect(a.semanticProjectionBytes).toStrictEqual(b.semanticProjectionBytes)

      assert.strictEqual(
        text(a.semanticProjectionBytes),
        '{"data":{"items":[{"tag":"public","value":"visible"},{"tag":"secret","value":null}]},"protected":{"/items/1/value":{"keyId":"fingerprint-key","value":"stable"}}}'
      )

      expect(yield* decodeJobPayload(Payload, a)).toStrictEqual(input)

      yield* Effect.forEach(
        [
          { ...input, extra: protectedValue() },
          {
            items: [
              input.items[0],
              { tag: "secret" as const, value: protectedValue("random-one", "changed") }
            ]
          },
          { items: [{ tag: "public" as const, value: "changed" }, input.items[1]] }
        ],
        (changed) =>
          Effect.gen(function* () {
            const encoded = yield* encodeJobPayload(Payload, changed)
            expect(a.semanticProjectionBytes).not.toStrictEqual(encoded.semanticProjectionBytes)
          }),
        { discard: true }
      )

      const publicOnly = yield* encodeJobPayload(Item, { tag: "public", value: "visible" })

      assert.strictEqual(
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

    yield* Effect.forEach(
      [choice, Schema.Union([Public, Private])],
      (schema) =>
        Effect.gen(function* () {
          yield* failure(encodeJobPayload(schema, payload), "invalid-schema")
        }),
      { discard: true }
    )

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

    const input = Arr.makeBy(16, () => ({
      tag: "second" as const,
      value: protectedValue()
    }))

    const first = yield* encodeJobPayload(schema, input)

    const replay = yield* encodeJobPayload(
      schema,
      Arr.map(input, (item) => ({ ...item, value: protectedValue("random-two") }))
    )

    expect(first.payloadBytes).not.toStrictEqual(replay.payloadBytes)
    expect(first.semanticProjectionBytes).toStrictEqual(replay.semanticProjectionBytes)
    expect(yield* decodeJobPayload(schema, first)).toStrictEqual(input)
  })
)

it.effect("preserves defects from an additional wire branch during projection", () =>
  Effect.gen(function* () {
    const defect = new Error("wire branch check defect")
    const Selected = Schema.Struct({ tag: Schema.Literal("selected"), value: Protected })

    const Alternative = Schema.Struct({
      tag: Schema.String.check(
        Schema.makeFilter(() => {
          // oxlint-disable-next-line effect-jobs/no-throw -- A foreign schema filter must propagate the original defect.
          throw defect
        })
      ).pipe(Schema.decodeTo(Schema.Literal("alternative"))),
      value: Protected
    })

    const schema = Schema.Union([Selected, Alternative])
    const input = { tag: "selected" as const, value: protectedValue() }
    const retained = yield* encodeJobPayload(Selected, input)

    Arr.forEach(
      [
        yield* Effect.exit(encodeJobPayload(schema, input)),
        yield* Effect.exit(decodeJobPayload(schema, retained))
      ],
      (exit: Exit.Exit<unknown, JobPayloadCodecError>) => {
        assert(Exit.isFailure(exit))
        assert.strictEqual(exit.cause.reasons.length, 1)
        const reason = exit.cause.reasons[0]
        assert(reason)
        assert(Cause.isDieReason(reason))
        assert.strictEqual(reason.defect, defect)
      }
    )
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
    expect(yield* encodeJobPayload(checked, input)).toStrictEqual(retained)
    expect(yield* decodeJobPayload(checked, retained)).toStrictEqual(input)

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

    yield* Effect.forEach(
      [Schema.Union([Protected, Public]).check(check), Schema.Union([Protected.check(check), Public])],
      (schema) =>
        Effect.gen(function* () {
          const first = yield* encodeJobPayload(schema, protectedValue())
          const replay = yield* encodeJobPayload(schema, protectedValue("random-two"))
          expect(first).toStrictEqual(retained)
          expect(first.payloadBytes).not.toStrictEqual(replay.payloadBytes)
          expect(replay.semanticProjectionBytes).toStrictEqual(retained.semanticProjectionBytes)
          expect(yield* decodeJobPayload(schema, retained)).toStrictEqual(protectedValue())
        }),
      { discard: true }
    )
  })
)

it.effect(
  "requires own canonical fingerprints, ignores all other protected bytes, and escapes schema paths",
  () =>
    Effect.gen(function* () {
      const P = JobPayload.protected(Schema.Unknown)

      yield* Effect.forEach(
        [undefined, NaN, Infinity, 1n, yield* dateFixture, "\ud800"],
        (fingerprint) =>
          Effect.gen(function* () {
            yield* failure(encodeJobPayload(P, { fingerprint, ciphertext: "PRIVATE" }), "invalid-json-value")
          }),
        { discard: true }
      )

      yield* failure(encodeJobPayload(P, { ciphertext: "PRIVATE" }), "invalid-protected-value")
      const inherited: unknown = Object.create({ fingerprint: "stable" })
      yield* failure(encodeJobPayload(P, inherited), "invalid-protected-value")
      const accessed = vi.fn(() => "PRIVATE")

      const exotic: unknown = Object.defineProperty(Object.create({}), "fingerprint", {
        enumerable: true,
        get: accessed
      })

      yield* failure(encodeJobPayload(P, exotic), "invalid-json-value")
      expect(accessed).not.toHaveBeenCalled()
      const Payload = Schema.Struct({ "a~/b": P })

      const a = yield* encodeJobPayload(Payload, {
        "a~/b": { fingerprint: { z: 1.5, a: true }, arbitrary: "one" }
      })

      const b = yield* encodeJobPayload(Payload, {
        "a~/b": { fingerprint: { a: true, z: 1.5 }, arbitrary: { other: "two" } }
      })

      expect(a.semanticProjectionBytes).toStrictEqual(b.semanticProjectionBytes)

      assert.strictEqual(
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
    const identity = (value: typeof Choice.Type) => value
    const wrap = (value: typeof Choice.Type) => ({ value })
    const singleton = (value: typeof Choice.Type) => [value]

    const wrappers = [
      { schema: Choice, wrap: identity, path: "" },
      {
        schema: Schema.Struct({ value: Choice }),
        wrap,
        path: "/value"
      },
      { schema: Schema.Array(Choice), wrap: singleton, path: "/0" },
      {
        schema: Schema.Struct({ value: Choice.pipe(Schema.optionalKey) }),
        wrap,
        path: "/value"
      }
    ]

    yield* Effect.forEach(
      wrappers,
      ({ schema, wrap, path }) =>
        Effect.gen(function* () {
          const first = yield* encodeJobPayload(schema, wrap(secret))

          const rotated = yield* encodeJobPayload(schema, wrap({ ...secret, ciphertext: "two" }))

          expect(first.semanticProjectionBytes).toStrictEqual(rotated.semanticProjectionBytes)

          yield* Effect.forEach(
            [
              { $protected: { path, fingerprint: "stable" } },
              { data: null, protected: { [path]: "stable" } },
              null,
              { ...secret, fingerprint: "changed" }
            ],
            (value) =>
              Effect.gen(function* () {
                const input = wrap(value)
                const encoded = yield* encodeJobPayload(schema, input)
                expect(first.semanticProjectionBytes).not.toStrictEqual(encoded.semanticProjectionBytes)
                expect(yield* decodeJobPayload(schema, encoded)).toStrictEqual(input)
              }),
            { discard: true }
          )

          expect(yield* decodeJobPayload(schema, first)).toStrictEqual(wrap(secret))
          // A fully public Unknown may contain the entire new representation verbatim.
          const imitation = yield* Schema.decodeEffect(json)(text(first.semanticProjectionBytes))
          const publicEncoded = yield* encodeJobPayload(Schema.Unknown, imitation)
          expect(first.semanticProjectionBytes).not.toStrictEqual(publicEncoded.semanticProjectionBytes)
          expect(yield* decodeJobPayload(Schema.Unknown, publicEncoded)).toStrictEqual(imitation)
        }),
      { discard: true }
    )

    const UnknownChoice = Schema.Union([Secret, Schema.Unknown])
    const protectedEncoded = yield* encodeJobPayload(UnknownChoice, secret)

    yield* Effect.forEach(
      [{ $protected: { path: "", fingerprint: "stable" } }, { data: null, protected: { "": "stable" } }],
      (value) =>
        Effect.gen(function* () {
          const encoded = yield* encodeJobPayload(UnknownChoice, value)
          expect(protectedEncoded.semanticProjectionBytes).not.toStrictEqual(encoded.semanticProjectionBytes)
          expect(yield* decodeJobPayload(UnknownChoice, encoded)).toStrictEqual(value)
        }),
      { discard: true }
    )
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

    const reencrypted = yield* encodeJobPayload(Payload, {
      ...input,
      value: protectedValue("random-two")
    })

    expect(encoded.payloadBytes).not.toStrictEqual(reencrypted.payloadBytes)
    expect(encoded.semanticProjectionBytes).toStrictEqual(reencrypted.semanticProjectionBytes)

    assert.strictEqual(
      text(encoded.semanticProjectionBytes),
      '{"data":{"label":"original","tag":"secret","value":null},"protected":{"/value":{"keyId":"fingerprint-key","value":"stable"}}}'
    )

    yield* Effect.forEach(
      [
        { ...input, label: "changed" },
        { ...input, value: protectedValue("random-one", "changed") }
      ],
      (changed) =>
        Effect.gen(function* () {
          const result = yield* encodeJobPayload(Payload, changed)
          expect(encoded.semanticProjectionBytes).not.toStrictEqual(result.semanticProjectionBytes)
        }),
      { discard: true }
    )

    const Optional = Schema.Struct({ value: Protected.pipe(Schema.optional) })
    const omitted = yield* encodeJobPayload(Optional, {})
    assert.strictEqual(text(omitted.payloadBytes), "{}")
    const present = yield* encodeJobPayload(Optional, { value: protectedValue() })

    expect(yield* decodeJobPayload(Optional, present)).toStrictEqual({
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
      // oxlint-disable-next-line effect-jobs/no-mutation -- A cyclic input must refer back to itself.
      cyclic["self"] = cyclic
      const sparse: Array<string> = []
      // oxlint-disable-next-line effect-jobs/no-mutation -- A missing array slot differs from an explicit undefined.
      sparse.length = 1

      const accessor = Object.defineProperty({}, "x", {
        enumerable: true,
        get: () => {
          // oxlint-disable-next-line effect-jobs/no-throw -- A hostile getter must never run during payload validation.
          throw new Error("PRIVATE")
        }
      })

      const hidden = Object.defineProperty({}, "x", { value: "PRIVATE" })
      const symbol = { [Symbol("PRIVATE")]: 1 }
      const serialize = () => "PRIVATE"
      const toJSON = { toJSON: serialize }

      yield* Effect.forEach(
        [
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
          yield* dateFixture,
          new Map(),
          "\ud800"
        ],
        (value) =>
          Effect.gen(function* () {
            yield* failure(encodeJobPayload(Schema.Unknown, value), "invalid-json-value")
          }),
        { discard: true }
      )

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
      assert.strictEqual(text(encoded.payloadBytes), '{"x":"ok"}')
    })
)

it.effect("enforces precise payload/projection byte, depth, subtree count and UTF-8 path bounds", () =>
  Effect.gen(function* () {
    const PayloadBound = JobPayload.protected(
      Schema.Struct({ ciphertext: Schema.String, fingerprint: Schema.String })
    )

    const payloadOverhead = bytes('{"ciphertext":"","fingerprint":"x"}').length

    const exact = yield* encodeJobPayload(PayloadBound, {
      ciphertext: Str.repeat("x", 65536 - payloadOverhead),
      fingerprint: "x"
    })

    assert.strictEqual(exact.payloadBytes.length, 65536)
    yield* failure(encodeJobPayload(Schema.String, Str.repeat("x", 65535)), "payload-too-large")

    const multi = yield* encodeJobPayload(PayloadBound, {
      ciphertext:
        Str.repeat("é", Math.floor((65536 - payloadOverhead) / 2)) +
        Str.repeat("x", (65536 - payloadOverhead) % 2),
      fingerprint: "x"
    })

    assert.strictEqual(multi.payloadBytes.length, 65536)
    yield* failure(encodeJobPayload(Schema.String, Str.repeat("é", 32768)), "payload-too-large")

    const deep = (depth: number): unknown =>
      Arr.reduce(
        Arr.makeBy(depth, () => null),
        null,
        (value: unknown): unknown => [value]
      )

    const deepest = yield* encodeJobPayload(Schema.Unknown, deep(32))
    yield* decodeJobPayload(Schema.Unknown, deepest)
    yield* failure(encodeJobPayload(Schema.Unknown, deep(33)), "payload-too-deep")
    yield* failure(decodeJobPayload(Schema.Unknown, artifact(yield* stringify(deep(33)))), "payload-too-deep")
    const ArrayPayload = Schema.Array(Protected)

    const sixteen = yield* encodeJobPayload(
      ArrayPayload,
      Arr.makeBy(16, () => protectedValue())
    )

    yield* decodeJobPayload(ArrayPayload, sixteen)

    yield* failure(
      encodeJobPayload(
        ArrayPayload,
        Arr.makeBy(17, () => protectedValue())
      ),
      "too-many-protected-subtrees"
    )

    yield* failure(
      decodeJobPayload(
        ArrayPayload,
        artifact(
          yield* stringify(
            Arr.makeBy(17, () => ({
              ciphertext: "a",
              fingerprint: { keyId: "x", value: "x" }
            }))
          )
        )
      ),
      "too-many-protected-subtrees"
    )

    yield* Effect.forEach(
      [Str.repeat("x", 256), Str.repeat("x", 1023), Str.repeat("é", 511) + "x"],
      (key) =>
        Effect.gen(function* () {
          const S = Schema.Struct({ [key]: Protected })
          const encoded = yield* encodeJobPayload(S, { [key]: protectedValue() })
          yield* decodeJobPayload(S, encoded)
        }),
      { discard: true }
    )

    yield* Effect.forEach(
      [Str.repeat("x", 1024), Str.repeat("é", 512), Str.repeat("~", 512)],
      (key) =>
        Effect.gen(function* () {
          yield* failure(
            encodeJobPayload(Schema.Struct({ [key]: Protected }), { [key]: protectedValue() }),
            "schema-path-too-long"
          )
        }),
      { discard: true }
    )

    const RootProtected = JobPayload.protected(Schema.Struct({ fingerprint: Schema.String }))
    const overhead = bytes('{"data":null,"protected":{"":""}}').length

    const projected = yield* encodeJobPayload(RootProtected, {
      fingerprint: Str.repeat("x", 65536 - overhead)
    })

    assert.strictEqual(projected.semanticProjectionBytes.length, 65536)
    yield* decodeJobPayload(RootProtected, projected)
    const publicOverhead = bytes('{"data":"","protected":{}}').length

    const publicExact = yield* encodeJobPayload(Schema.String, Str.repeat("x", 65536 - publicOverhead))

    assert.strictEqual(publicExact.semanticProjectionBytes.length, 65536)

    yield* failure(
      encodeJobPayload(Schema.String, Str.repeat("x", 65537 - publicOverhead)),
      "projection-too-large"
    )

    yield* failure(
      encodeJobPayload(RootProtected, { fingerprint: Str.repeat("x", 65537 - overhead) }),
      "projection-too-large"
    )
  })
)

it.effect("rejects malformed, noncanonical, invalid schema and inconsistent decode artifacts", () =>
  Effect.gen(function* () {
    yield* Effect.forEach(
      [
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
      ],
      (payload) =>
        Effect.gen(function* () {
          const reason = Match.value(payload).pipe(
            Match.whenOr("1e999", '"\\ud800"', () => "invalid-json-value" as const),
            Match.orElse(() => "invalid-encoding" as const)
          )

          yield* failure(decodeJobPayload(Schema.Unknown, artifact(payload)), reason)
        }),
      { discard: true }
    )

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

    const path = Str.repeat("x", 1024)

    const pathPayload = yield* stringify({
      [path]: { ciphertext: "a", fingerprint: { keyId: "x", value: "x" } }
    })

    yield* failure(
      decodeJobPayload(Schema.Struct({ [path]: Protected }), artifact(pathPayload)),
      "schema-path-too-long"
    )
  })
)

it.effect("validates deep array declarations without exhausting the runtime stack", () =>
  Effect.gen(function* () {
    const leaf: Schema.Top = Schema.String
    const nested = (depth: number) => Arr.reduce(Arr.range(1, depth), leaf, (item) => Schema.Array(item))

    yield* prepareProjection(nested(500))

    yield* Effect.forEach([600, 700], (depth) =>
      Effect.gen(function* () {
        const issue = yield* Effect.flip(prepareProjection(nested(depth)))
        expect(issue.reason).toBe("schema-path-too-long")
      })
    )
  })
)

it.effect("does not invoke domain decoding when projection or encoded schema is invalid", () =>
  Effect.gen(function* () {
    const decoded = vi.fn((value: string) => value)

    const Payload = Schema.String.pipe(
      Schema.decodeTo(Schema.String, {
        decode: SchemaGetter.transform((value) => decoded(value)),
        encode: SchemaGetter.transform((value) => value)
      })
    )

    yield* failure(decodeJobPayload(Payload, artifact('"PRIVATE"', '"mismatch"')), "projection-mismatch")
    yield* failure(decodeJobPayload(Payload, artifact("42")), "invalid-schema")
    expect(decoded).toHaveBeenCalledTimes(0)
    assert.strictEqual(yield* decodeJobPayload(Payload, artifact('"valid"')), "valid")
    expect(decoded).toHaveBeenCalledTimes(1)
  })
)

it.effect("persists validated encoded domain transforms, explicitly rejects unsupported mappings", () =>
  Effect.gen(function* () {
    const Payload = Schema.Struct({ amount: Schema.NumberFromString })
    const encoded = yield* encodeJobPayload(Payload, { amount: 1.5 })
    assert.strictEqual(text(encoded.payloadBytes), '{"amount":"1.5"}')

    expect(yield* decodeJobPayload(Payload, encoded)).toStrictEqual({
      amount: 1.5
    })

    yield* Effect.forEach(
      [NaN, Infinity, -Infinity],
      (value) =>
        Effect.gen(function* () {
          yield* failure(encodeJobPayload(Schema.NumberFromString, value), "invalid-json-value")

          yield* failure(
            decodeJobPayload(Schema.NumberFromString, artifact(yield* stringify(String(value)))),
            "invalid-json-value"
          )
        }),
      { discard: true }
    )

    const DatePayload = Schema.Struct({ date: Schema.DateFromString })
    const bigint = 9007199254740993n
    const bigintEncoded = yield* encodeJobPayload(Schema.BigIntFromString, bigint)
    assert.strictEqual(text(bigintEncoded.payloadBytes), '"9007199254740993"')
    assert.strictEqual(yield* decodeJobPayload(Schema.BigIntFromString, bigintEncoded), bigint)
    const date = yield* dateFixture
    const dateEncoded = yield* encodeJobPayload(DatePayload, { date })

    expect(yield* decodeJobPayload(DatePayload, dateEncoded)).toStrictEqual({
      date
    })

    const TransformedFingerprint = JobPayload.protected(
      Schema.Struct({ ciphertext: Schema.String, fingerprint: Schema.NumberFromString })
    )

    const transformed = yield* encodeJobPayload(TransformedFingerprint, {
      ciphertext: "random",
      fingerprint: 1.5
    })

    assert.strictEqual(text(transformed.semanticProjectionBytes), '{"data":null,"protected":{"":"1.5"}}')

    expect(yield* decodeJobPayload(TransformedFingerprint, transformed)).toStrictEqual({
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

    yield* Effect.forEach(
      [
        Schema.Tuple([Protected]),
        recursive,
        transform,
        JobPayload.protected(Schema.NumberFromString),
        Schema.Record(Schema.String, Protected),
        Schema.declare((value): value is object => typeof value === "object")
      ],
      (schema) =>
        Effect.gen(function* () {
          yield* failure(encodeJobPayload(schema, {}), "invalid-schema")
          yield* failure(decodeJobPayload(schema, artifact("{}")), "invalid-schema")
        }),
      { discard: true }
    )
  })
)

class Encoding extends Context.Service<Encoding, { readonly prefix: string }>()("tests/codec/Encoding") {}
class Decoding extends Context.Service<Decoding, { readonly prefix: string }>()("tests/codec/Decoding") {}

const Serviced = Schema.String.pipe(
  Schema.decodeTo(Schema.Number, {
    decode: SchemaGetter.transformEffect((value) =>
      Effect.gen(function* () {
        const { prefix } = yield* Decoding

        return Number(Str.slice(value, prefix.length))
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

    assert.strictEqual(text(encoded.payloadBytes), '"n:1.5"')

    assert.strictEqual(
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

    assert.strictEqual(yield* decodeJobPayload(Snapshot, encoded), "n:1.5")
    const first = yield* encodeJobPayload(Schema.Unknown, { value: "before" })
    first.payloadBytes.fill(0)
    assert.strictEqual(text(first.semanticProjectionBytes), '{"data":{"value":"before"},"protected":{}}')
    const next = yield* encodeJobPayload(Schema.Unknown, { value: "before" })
    assert.strictEqual(text(next.payloadBytes), '{"value":"before"}')
  })
)

it.effect("checks the runtime array index in both codec directions", () =>
  Effect.gen(function* () {
    const key = Str.repeat("x", 1021)
    const item = { [key]: "value" }
    const schema = Schema.Array(Schema.Struct({ [key]: Schema.String }))
    const boundary = Arr.makeBy(10, () => item)
    const encoded = yield* encodeJobPayload(schema, boundary)
    expect(yield* decodeJobPayload(schema, encoded)).toStrictEqual(boundary)

    const overlong = [...boundary, item]
    yield* failure(encodeJobPayload(schema, overlong), "schema-path-too-long")
    yield* failure(decodeJobPayload(schema, artifact(yield* stringify(overlong))), "schema-path-too-long")
  })
)
