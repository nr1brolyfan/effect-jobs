import { Effect, Schema } from "effect"
import { expect, test } from "vitest"
import { encodeResult, maximumResultBytes } from "../../../src/internal/flow/Results.js"

test("bounds the combined result and projection by encoded UTF-8 bytes", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const artifact = yield* encodeResult(Schema.String, "a".repeat(4000))
      expect(
        artifact.payloadBytes.byteLength + artifact.semanticProjectionBytes.byteLength
      ).toBeLessThanOrEqual(maximumResultBytes)

      const value = "é".repeat(3000)
      const oversized = yield* encodeResult(Schema.String, value).pipe(Effect.result)
      expect(oversized).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "JobPayloadCodecError", reason: "payload-too-large" }
      })
      expect(JSON.stringify(oversized)).not.toContain(value)
    })
  ))
