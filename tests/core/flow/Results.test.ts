import { Effect, Schema } from "effect"
import { expect, test } from "vitest"
import * as Job from "../../../src/Job.js"
import { JobId } from "../../../src/JobId.js"
import {
  bindResults,
  encodeResult,
  makeReader,
  maximumResultBytes,
  maximumResultPage,
  type RawRequest
} from "../../../src/internal/flow/Results.js"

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

test("rejects malformed result page input before calling the raw reader", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const job = yield* Job.make({ name: "page.notify", payload: Schema.String })
      const read = makeReader(() => Effect.die("unexpected raw page read"))
      const { page } = bindResults({ notify: { job } }, read)
      const malformed: ReadonlyArray<unknown> = [
        null,
        undefined,
        [],
        {},
        { child: ["notify"] },
        { child: { toString: null } },
        { child: "constructor" },
        { child: "notify", result: undefined },
        { child: "notify", cursor: {} },
        { child: "notify", cursor: null },
        { child: "notify", limit: null },
        { child: "notify", limit: "1" },
        { child: "notify", limit: 0 },
        { child: "notify", limit: 1.5 },
        { child: "notify", limit: maximumResultPage + 1 }
      ]

      for (const request of malformed) {
        // Simulate decoded external/JavaScript inputs at the public page boundary.
        const pageResult = yield* page(request as Parameters<typeof page>[0]).pipe(
          Effect.result
        )
        expect(pageResult).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "FlowResultReadError", reason: "invalid-request" }
        })
      }
    })
  ))

test("keeps page defaults, explicit bounds and reader-scoped continuations", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const job = yield* Job.make({ name: "page.notify", payload: Schema.String })
      const childJobId = yield* Schema.decodeEffect(JobId)("child-id")
      const requests: Array<RawRequest> = []
      const children = { notify: { job }, other: { job } }
      const reader = makeReader((request) =>
        Effect.sync(() => {
          requests.push(request)
          return {
            more: request.after < 0,
            rows: [
              {
                childJobId,
                key: "key",
                ordinal: request.after + 1,
                outcome: "Completed",
                failureCode: null,
                encoded: null
              }
            ]
          }
        })
      )
      const { page } = bindResults(children, reader)
      const first = yield* page({ child: "notify" })
      expect(first.entries).toEqual([
        { _tag: "Completed", childJobId, key: "key", result: undefined }
      ])
      if (first.next === undefined) {
        throw new Error("expected a continuation")
      }
      const next = yield* page({ child: "notify", cursor: first.next, limit: 1 })
      expect(next.next).toBeUndefined()
      yield* page({ child: "notify", limit: maximumResultPage })
      for (const request of [
        page({ child: "other", cursor: first.next }),
        bindResults(
          children,
          makeReader(() => Effect.die("unexpected raw page read"))
        ).page({ child: "notify", cursor: first.next })
      ]) {
        expect(yield* Effect.result(request)).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "FlowResultReadError", reason: "invalid-request" }
        })
      }
      expect(requests).toEqual([
        { child: "notify", after: -1, limit: maximumResultPage },
        { child: "notify", after: 0, limit: 1 },
        { child: "notify", after: -1, limit: maximumResultPage }
      ])
    })
  ))
