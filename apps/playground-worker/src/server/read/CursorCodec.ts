import { JobFilters, Cursor, filterKeys } from "@effect-jobs/playground-contracts/Jobs"
import { SandboxRef } from "@effect-jobs/playground-contracts/Sandbox"
import { PlaygroundError } from "@effect-jobs/playground-contracts/Services"
import { Context, Effect, Layer, Schema } from "effect"

const After = Schema.String.pipe(Schema.check(Schema.isMinLength(1), Schema.isMaxLength(128)))

export type Position = typeof Position.Type

const Position = Schema.Union([
  Schema.Struct({
    version: Schema.Literal(1),
    sandbox: SandboxRef,
    filters: JobFilters.pipe(Schema.encodeKeys({ name: "kind" })),
    after: After
  }).pipe(
    Schema.check(
      Schema.makeFilter((p) => p.filters.resolution === undefined && p.filters.needsAttention === undefined)
    )
  ),
  Schema.Struct({
    version: Schema.Literal(2),
    view: Schema.Literals(["jobs", "problems"]),
    sandbox: SandboxRef,
    filters: JobFilters.pipe(Schema.encodeKeys({ name: "kind" })),
    after: After
  }),
  Schema.Struct({
    version: Schema.Literal(3),
    view: Schema.Literals(["jobs", "problems"]),
    sandbox: SandboxRef,
    filterHash: Schema.String.pipe(Schema.check(Schema.isPattern(/^[a-zA-Z0-9_-]{43}$/u))),
    after: After
  }),
  Schema.Struct({
    version: Schema.Literal(2),
    view: Schema.Literals(["history", "related"]),
    sandbox: SandboxRef,
    jobId: After,
    after: Schema.String.pipe(Schema.check(Schema.isMinLength(1), Schema.isMaxLength(512)))
  })
])

export class CursorCodec extends Context.Service<
  CursorCodec,
  {
    readonly encode: (position: Position) => Effect.Effect<Cursor, PlaygroundError>
    readonly decode: (cursor: Cursor) => Effect.Effect<Position, PlaygroundError>
  }
>()("playground/read/CursorCodec") {}
const utf8 = new TextEncoder()
const text = new TextDecoder("utf-8", { fatal: true })

const encodeBytes = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "")

// Sign a fixed-size binding so even maximum-length filters fit the 1024-byte
// cursor. Absent and explicitly undefined filters are the same request.
const orderedKeys = [...filterKeys].sort()
export const filterHash = (filters: JobFilters) =>
  Effect.tryPromise({
    try: () =>
      crypto.subtle.digest(
        "SHA-256",
        utf8.encode(
          JSON.stringify(
            orderedKeys.filter((key) => filters[key] !== undefined).map((key) => [key, filters[key]])
          )
        )
      ),
    catch: () => new PlaygroundError({ code: "unavailable" })
  }).pipe(Effect.map((digest) => encodeBytes(new Uint8Array(digest))))

const decodeBytes = Effect.fnUntraced(function* (value: string) {
  if (!/^[A-Za-z0-9_-]+$/u.test(value)) {
    return yield* new PlaygroundError({ code: "invalid-request" })
  }

  const bytes = yield* Effect.try({
    try: () => Uint8Array.from(atob(value.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0)),
    catch: () => new PlaygroundError({ code: "invalid-request" })
  })

  const canonical = yield* Effect.try({
    try: () => encodeBytes(bytes),
    catch: () => new PlaygroundError({ code: "invalid-request" })
  })

  if (canonical !== value) {
    return yield* new PlaygroundError({ code: "invalid-request" })
  }

  return bytes
})

// WebCrypto is the portable FFI. The application supplies an HMAC SHA-256 key;
// no key/env access or lifetime starts here. Rotation invalidates old cursors.
export const make = (key: CryptoKey): typeof CursorCodec.Service => {
  const algorithm = key.algorithm as HmacKeyAlgorithm

  if (
    key.type !== "secret" ||
    algorithm.name !== "HMAC" ||
    algorithm.hash.name !== "SHA-256" ||
    algorithm.length < 256 ||
    !key.usages.includes("sign") ||
    !key.usages.includes("verify")
  ) {
    throw new Error("Cursor key requires HMAC SHA-256 and sign/verify usages")
  }

  return {
    encode: (position) =>
      Schema.encodeEffect(Position)(position, { onExcessProperty: "error" }).pipe(
        Effect.mapError(() => new PlaygroundError({ code: "unavailable" })),
        Effect.flatMap((decoded) =>
          Effect.tryPromise({
            try: async () => {
              const body = utf8.encode(JSON.stringify(decoded))
              const signature = await crypto.subtle.sign("HMAC", key, body)

              return `${encodeBytes(body)}.${encodeBytes(new Uint8Array(signature))}`
            },
            catch: () => new PlaygroundError({ code: "unavailable" })
          })
        ),
        Effect.flatMap((value) =>
          Schema.decodeUnknownEffect(Cursor)(value).pipe(
            Effect.mapError(() => new PlaygroundError({ code: "unavailable" }))
          )
        )
      ),
    decode: (cursor) =>
      Schema.decodeUnknownEffect(Cursor)(cursor).pipe(
        Effect.mapError(() => new PlaygroundError({ code: "invalid-request" })),
        Effect.flatMap(
          Effect.fnUntraced(function* (cursor) {
            const parts = cursor.split(".")

            if (parts.length !== 2) {
              return yield* new PlaygroundError({ code: "invalid-request" })
            }

            const body = yield* decodeBytes(parts[0]!)
            const signature = yield* decodeBytes(parts[1]!)

            if (signature.byteLength !== 32) {
              return yield* new PlaygroundError({ code: "invalid-request" })
            }

            const verified = yield* Effect.tryPromise({
              try: () => crypto.subtle.verify("HMAC", key, signature, body),
              catch: () => new PlaygroundError({ code: "invalid-request" })
            })

            if (!verified) {
              return yield* new PlaygroundError({ code: "invalid-request" })
            }

            const value = yield* Effect.try({
              try: (): unknown => JSON.parse(text.decode(body)),
              catch: () => new PlaygroundError({ code: "invalid-request" })
            })

            return yield* Schema.decodeUnknownEffect(Position)(value, {
              onExcessProperty: "error"
            }).pipe(Effect.mapError(() => new PlaygroundError({ code: "invalid-request" })))
          })
        )
      )
  }
}

export const layer = (key: CryptoKey) => Layer.succeed(CursorCodec, make(key))
