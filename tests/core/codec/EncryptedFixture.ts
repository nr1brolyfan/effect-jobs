/** Real local AES-GCM/HMAC fixture. Application-owned, never a library default. */
import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto"
import * as Boolean from "effect/Boolean"
import * as Context from "effect/Context"
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import { Payload } from "../../../src/index.ts"

export const Document = Schema.Struct({
  recipient: Schema.String,
  total: Schema.BigIntFromString
})
export const Envelope = Schema.Struct({
  keyId: Schema.String,
  nonce: Schema.String,
  ciphertext: Schema.String,
  tag: Schema.String,
  fingerprint: Schema.String
})
export interface Keyring {
  readonly active: string
  readonly encryption: Readonly<Record<string, Uint8Array>>
  readonly fingerprint: Uint8Array
}
export class DocumentKeys extends Context.Service<DocumentKeys, Keyring>()("fixture/DocumentKeys") {}
export class PersonalKeys extends Context.Service<PersonalKeys, Keyring>()("fixture/PersonalKeys") {}
export class InvalidKeys extends Data.TaggedError("InvalidKeys")<{}> {}

export const keys = (active = "one", namespace = 1): Keyring => ({
  active,
  encryption: {
    one: new Uint8Array(32).fill(namespace),
    two: new Uint8Array(32).fill(namespace + 1)
  },
  fingerprint: new Uint8Array(32).fill(namespace + 2)
})
export const keysLayer = (config: Keyring) =>
  Layer.effect(
    DocumentKeys,
    Boolean.match(
      config.encryption[config.active]?.byteLength === 32 && config.fingerprint.byteLength === 32,
      {
        onTrue: () => Effect.succeed(config),
        onFalse: () => Effect.fail(new InvalidKeys())
      }
    )
  )

const canonical = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Struct({ recipient: Schema.String, total: Schema.String }))
)

const encryptionError = () => new Payload.JobEncryptionError()

const keyFor = (ring: Keyring, id: string) =>
  Effect.try({ try: () => ring.encryption[id], catch: encryptionError }).pipe(
    Effect.flatMap(Effect.fromNullishOr),
    Effect.mapError(encryptionError)
  )

const seal = Effect.fnUntraced(function* (ring: Keyring, value: typeof Document.Encoded) {
  const plaintext = yield* canonical(value).pipe(Effect.mapError(encryptionError))
  const key = yield* keyFor(ring, ring.active)

  return yield* Effect.try({
    try: () => {
      const nonce = randomBytes(12)
      const cipher = createCipheriv("aes-256-gcm", key, nonce)
      const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()])

      return {
        keyId: ring.active,
        nonce: nonce.toString("base64"),
        ciphertext: ciphertext.toString("base64"),
        tag: cipher.getAuthTag().toString("base64"),
        fingerprint: createHmac("sha256", ring.fingerprint).update(plaintext).digest("hex")
      }
    },
    catch: encryptionError
  })
})

// Check the wire shape here; the domain decoder still validates the bigint.
const decodeDocument = Schema.decodeEffect(Schema.fromJsonString(Schema.toEncoded(Document)))

const open = Effect.fnUntraced(function* (ring: Keyring, envelope: typeof Envelope.Type) {
  const key = yield* keyFor(ring, envelope.keyId)

  const { plaintext, expected } = yield* Effect.try({
    try: () => {
      const cipher = createDecipheriv("aes-256-gcm", key, Buffer.from(envelope.nonce, "base64"))
      cipher.setAuthTag(Buffer.from(envelope.tag, "base64"))

      const plaintext = Buffer.concat([
        cipher.update(Buffer.from(envelope.ciphertext, "base64")),
        cipher.final()
      ]).toString("utf8")

      const expected = createHmac("sha256", ring.fingerprint).update(plaintext).digest("hex")

      return { plaintext, expected }
    },
    catch: encryptionError
  })

  yield* Effect.fail(encryptionError()).pipe(Effect.when(Effect.succeed(expected !== envelope.fingerprint)))

  return yield* decodeDocument(plaintext).pipe(Effect.mapError(encryptionError))
})

const sealDocument: (typeof DocumentEncryption)["seal"] = (value) =>
  Effect.flatMap(DocumentKeys, (ring) => seal(ring, value))

const openDocument: (typeof DocumentEncryption)["open"] = (value) =>
  Effect.flatMap(DocumentKeys, (ring) => open(ring, value))

export const DocumentEncryption: Payload.EncryptionCodec<
  typeof Document.Encoded,
  typeof Envelope,
  DocumentKeys,
  DocumentKeys
> = {
  envelope: Envelope,
  seal: sealDocument,
  open: openDocument
}

const sealPersonal: (typeof PersonalEncryption)["seal"] = (value) =>
  Effect.flatMap(PersonalKeys, (ring) => seal(ring, value))

const openPersonal: (typeof PersonalEncryption)["open"] = (value) =>
  Effect.flatMap(PersonalKeys, (ring) => open(ring, value))

export const PersonalEncryption: Payload.EncryptionCodec<
  typeof Document.Encoded,
  typeof Envelope,
  PersonalKeys,
  PersonalKeys
> = {
  envelope: Envelope,
  seal: sealPersonal,
  open: openPersonal
}
export const encryptedDocument = Payload.encrypted({
  schema: Document,
  codec: DocumentEncryption
})
