import { describe, expect, it } from "@effect/vitest"
import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Layer from "effect/Layer"
import * as Match from "effect/Match"
import * as Number from "effect/Number"
import * as Ref from "effect/Ref"
import * as Schema from "effect/Schema"
import * as String from "effect/String"
import { vi } from "vitest"
import { Job, Jobs, Payload } from "../../../src/index.js"
import { JobPayloadCodecError } from "../../../src/internal/codec/Artifact.js"
import { canonicalBytes } from "../../../src/internal/codec/CanonicalJson.js"
import { prepareProjection, project } from "../../../src/internal/codec/ProtectedProjection.js"
import { encodeJobPayload, decodeJobPayload } from "../../../src/JobPayloadCodec.js"
import * as TestJobs from "../../../src/TestJobs.js"
import {
  Document,
  DocumentEncryption,
  DocumentKeys,
  encryptedDocument,
  Envelope,
  InvalidKeys,
  keys,
  keysLayer,
  PersonalEncryption,
  PersonalKeys
} from "./EncryptedFixture.js"
import { seed } from "./Seed.js"

const document = { recipient: "PRIVATE recipient", total: 123n }

const invoiceSchema = Effect.map(encryptedDocument, (document) =>
  Schema.Struct({ invoiceId: Schema.String, document })
)

const decodeInvoice = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Struct({ invoiceId: Schema.String, document: Envelope }))
)

const value = { invoiceId: "public-invoice", document }
const configured = keysLayer(keys())
const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes)

const withKeys = <A, E>(effect: Effect.Effect<A, E, DocumentKeys>) => effect.pipe(Effect.provide(configured))

// Build internally consistent artifact bytes from hostile wire values, as a DB
// writer could. A projection is semantic equality, never authenticity proof.
const artifact = (schema: Schema.Top, wire: unknown) =>
  Effect.gen(function* () {
    const { ast, checkedUnions } = yield* prepareProjection(schema)
    const projection = yield* project(ast, wire, checkedUnions)

    return {
      formatVersion: 1 as const,
      payloadBytes: yield* canonicalBytes(wire, 65536, "payload-too-large"),
      semanticProjectionBytes: yield* canonicalBytes(projection, 65536, "projection-too-large", -1)
    }
  })

describe("schema-bound local encrypted fields", () => {
  it.effect(
    "stores only envelopes, opens validated domain before handler, fingerprints survive nonce/rotation",
    () =>
      Effect.gen(function* () {
        const schema = yield* invoiceSchema
        const a = yield* withKeys(encodeJobPayload(schema, value))
        const b = yield* withKeys(encodeJobPayload(schema, value))

        const rotated = yield* encodeJobPayload(schema, value).pipe(Effect.provide(keysLayer(keys("two"))))

        expect(text(a.payloadBytes)).toContain("public-invoice")
        expect(text(a.payloadBytes)).not.toContain("PRIVATE")
        expect(text(a.semanticProjectionBytes)).not.toContain("PRIVATE")
        expect(a.payloadBytes).not.toEqual(b.payloadBytes)
        expect(a.semanticProjectionBytes).toEqual(b.semanticProjectionBytes)
        expect(a.semanticProjectionBytes).toEqual(rotated.semanticProjectionBytes)

        expect(yield* decodeJobPayload(schema, a).pipe(Effect.provide(keysLayer(keys("two"))))).toEqual(value)

        const changed = yield* withKeys(
          encodeJobPayload(schema, { ...value, document: { ...document, total: 124n } })
        )

        expect(changed.semanticProjectionBytes).not.toEqual(a.semanticProjectionBytes)
        const calls = yield* Ref.make(0)

        const receipt = Job.make("receipt", { input: schema })

        const handler = receipt.handle((input) =>
          Effect.gen(function* () {
            expect(input).toEqual(value)
            yield* Ref.update(calls, Number.increment)
          })
        )

        const live = Layer.merge(Jobs.client(receipt), Jobs.worker(handler)).pipe(
          Layer.provide(TestJobs.layer)
        )

        yield* withKeys(
          Effect.gen(function* () {
            const options = { key: "invoice" }
            const first = yield* receipt.submit(value, options)

            const duplicate = yield* receipt
              .submit(value, options)
              .pipe(Effect.provide(keysLayer(keys("two"))))

            expect(duplicate.id).toBe(first.id)

            const conflict = yield* Effect.flip(
              receipt.submit({ ...value, document: { ...document, total: 124n } }, options)
            )

            expect(conflict._tag).toBe("Conflict")
            expect((yield* Jobs.drain()).started).toBe(1)
            expect((yield* first.status)._tag).toBe("Succeeded")
          }).pipe(Effect.provide(live))
        )

        expect(yield* Ref.get(calls)).toBe(1)
      })
  )

  it.effect(
    "rejects tamper, unknown/wrong keys, malformed ciphertext and invalid opened domain without private errors",
    () =>
      Effect.gen(function* () {
        const schema = yield* invoiceSchema
        const encoded = yield* withKeys(encodeJobPayload(schema, value))

        const wire = yield* decodeInvoice(text(encoded.payloadBytes))

        const invalidDomain = yield* withKeys(
          DocumentEncryption.seal({ recipient: "PRIVATE", total: "not-a-bigint" })
        )

        yield* Effect.forEach(
          [
            { ...wire.document, keyId: "unknown" },
            { ...wire.document, tag: "bad" },
            { ...wire.document, ciphertext: "bad" },
            invalidDomain
          ],
          (document) =>
            Effect.gen(function* () {
              const candidate = yield* artifact(schema, { invoiceId: wire.invoiceId, document })
              const error = yield* withKeys(Effect.flip(decodeJobPayload(schema, candidate)))
              expect(error).toBeInstanceOf(JobPayloadCodecError)

              expect(yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(error)).not.toContain(
                "PRIVATE"
              )
            }),
          { discard: true }
        )

        const wrong = yield* Effect.exit(
          decodeJobPayload(schema, encoded).pipe(Effect.provide(keysLayer(keys("one", 9))))
        )

        expect(Exit.isFailure(wrong)).toBe(true)

        expect(
          yield* withKeys(
            Effect.flip(
              decodeJobPayload(schema, {
                ...encoded,
                payloadBytes: new TextEncoder().encode("{}")
              })
            )
          )
        ).toBeInstanceOf(JobPayloadCodecError)
      })
  )

  it.effect(
    "supports independent services, nesting, optional/array/union branches and annotation rebuilding",
    () =>
      Effect.gen(function* () {
        const EncryptedDocument = yield* encryptedDocument
        const personal = yield* Payload.encrypted({ schema: Document, codec: PersonalEncryption })

        const item = Schema.Union([
          Schema.Struct({ tag: Schema.Literal("private"), value: EncryptedDocument }),
          Schema.Struct({ tag: Schema.Literal("personal"), value: personal })
        ])

        const matrix = Schema.Struct({
          nested: Schema.Struct({
            first: EncryptedDocument.annotate({ title: "Receipt" }),
            second: personal
          }),
          items: Schema.Array(item),
          optional: EncryptedDocument.pipe(Schema.optionalKey)
        })

        const input = {
          nested: { first: document, second: document },
          items: [
            { tag: "private" as const, value: document },
            { tag: "personal" as const, value: document }
          ]
        }

        const layers = Layer.merge(configured, Layer.succeed(PersonalKeys, keys("one", 10)))
        const encoded = yield* encodeJobPayload(matrix, input).pipe(Effect.provide(layers))

        expect(yield* decodeJobPayload(matrix, encoded).pipe(Effect.provide(layers))).toEqual(input)

        const optional = yield* withKeys(
          encodeJobPayload(Schema.Struct({ optional: EncryptedDocument.pipe(Schema.optionalKey) }), {
            optional: document
          })
        )

        expect(text(optional.semanticProjectionBytes)).toContain("/optional")

        expect(
          yield* Effect.flip(
            Payload.encrypted({
              schema: Schema.Struct({
                nested: EncryptedDocument.annotate({ title: "copy" })
              }),
              codec: {
                envelope: Envelope,
                seal: () => Effect.die("unused"),
                open: () => Effect.die("unused")
              }
            })
          )
        ).toBeInstanceOf(Payload.InvalidEncryptedSchema)
      })
  )

  it.effect(
    "validates domain before seal, enforces final bytes and preserves arbitrary defects/interruption",
    () =>
      Effect.gen(function* () {
        const schema = yield* invoiceSchema
        const seal = vi.fn(DocumentEncryption.seal)

        const bound = yield* Payload.encrypted({
          schema: Document,
          codec: {
            ...DocumentEncryption,
            seal
          }
        })

        // @ts-expect-error A string total must fail domain validation before sealing.
        yield* withKeys(Effect.flip(encodeJobPayload(bound, { recipient: "x", total: "invalid" })))
        expect(seal).toHaveBeenCalledTimes(0)

        const error = yield* withKeys(
          Effect.flip(
            encodeJobPayload(schema, {
              ...value,
              document: { recipient: String.repeat("x", 70000), total: 1n }
            })
          )
        )

        expect(error.reason).toBe("payload-too-large")

        yield* Effect.forEach(
          [() => Effect.die("fixture defect"), () => Effect.interrupt],
          (open) =>
            Effect.gen(function* () {
              const fail = yield* Payload.encrypted({
                schema: Document,
                codec: { ...DocumentEncryption, open }
              })

              const encoded = yield* withKeys(encodeJobPayload(fail, document))

              const exit = yield* Effect.exit(
                decodeJobPayload(fail, encoded).pipe(Effect.provide(configured))
              )

              expect(Exit.isFailure(exit)).toBe(true)

              Match.value(exit).pipe(
                Match.tag("Failure", ({ cause }) => {
                  expect(Cause.hasFails(cause)).toBe(false)
                }),
                Match.orElse(() => undefined)
              )
            }),
          { discard: true }
        )

        const invalid = yield* Effect.exit(
          Effect.void.pipe(Effect.provide(keysLayer({ ...keys(), fingerprint: new Uint8Array(1) })))
        )

        expect(Exit.isFailure(invalid)).toBe(true)

        Match.value(invalid).pipe(
          Match.tag("Failure", ({ cause }) => {
            expect(Cause.squash(cause)).toBeInstanceOf(InvalidKeys)
          }),
          Match.orElse(() => undefined)
        )
      })
  )
})

it.effect("rejects malformed or invalid opened artifacts before claim", () =>
  Effect.gen(function* () {
    const schema = yield* invoiceSchema
    const definition = Job.make("receipt", { input: schema })
    const good = yield* withKeys(encodeJobPayload(schema, value))

    const wire = yield* decodeInvoice(text(good.payloadBytes))

    const invalidDomain = yield* withKeys(
      DocumentEncryption.seal({ recipient: "PRIVATE", total: "not-a-bigint" })
    )

    yield* Effect.forEach(
      [
        { ...wire.document, tag: "bad" },
        { ...wire.document, ciphertext: "bad" },
        { ...wire.document, tag: null },
        invalidDomain
      ],
      (document) =>
        Effect.gen(function* () {
          const bad = yield* artifact(schema, { ...wire, document })
          const calls = yield* Ref.make(0)

          const handler = definition.handle(() => Ref.update(calls, Number.increment))

          const live = Layer.merge(Jobs.client(definition), Jobs.worker(handler)).pipe(
            Layer.provideMerge(TestJobs.layer)
          )

          yield* withKeys(
            Effect.gen(function* () {
              const id = yield* seed(definition, bad)
              expect((yield* Jobs.drain()).started).toBe(0)

              expect(yield* definition.run(id).status).toMatchObject({
                _tag: "Failed",
                failure: "InvalidData",
                attempt: 0
              })
            }).pipe(Effect.provide(live))
          )

          expect(yield* Ref.get(calls)).toBe(0)
        }),
      { discard: true }
    )
  })
)
