// Direct built-module qualification, NOT an installed/public-subpath test.
// Run after build: node tests/core/codec/portable-smoke.ts
//                  bun tests/core/codec/portable-smoke.ts
import assert from "node:assert/strict"
import { Effect, Schema } from "effect"
import { JobPayloadCodecError } from "../../../dist/JobContract.js"
import * as JobPayload from "../../../dist/JobPayload.js"
import { encodeJobPayload, decodeJobPayload } from "../../../dist/JobPayloadCodec.js"

const Protected = JobPayload.protected(
  Schema.Struct({ ciphertext: Schema.String, fingerprint: Schema.String })
)

const Payload = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("public"), value: Schema.String }),
  Schema.Struct({
    kind: Schema.Literal("secret"),
    value: Protected,
    amount: Schema.NumberFromString
  })
])

const input: typeof Payload.Type = {
  kind: "secret",
  value: { ciphertext: "one", fingerprint: "stable" },
  amount: 1.5
}

const first = await Effect.runPromise(encodeJobPayload(Payload, input))

const second = await Effect.runPromise(
  encodeJobPayload(Payload, { ...input, value: { ...input.value, ciphertext: "two" } })
)

assert.notDeepEqual(first.payloadBytes, second.payloadBytes)
assert.deepEqual(first.semanticProjectionBytes, second.semanticProjectionBytes)

assert.equal(
  new TextDecoder().decode(first.semanticProjectionBytes),
  '{"data":{"amount":"1.5","kind":"secret","value":null},"protected":{"/value":"stable"}}'
)

assert.deepEqual(await Effect.runPromise(decodeJobPayload(Payload, first)), input)

const error = await Effect.runPromise(
  Effect.flip(decodeJobPayload(Payload, { ...first, semanticProjectionBytes: first.payloadBytes }))
)

assert.ok(error instanceof JobPayloadCodecError)
assert.equal(error.reason, "projection-mismatch")
console.log(`PASS built codec smoke: Node ${process.version}, Bun ${process.versions.bun ?? "absent"}`)
