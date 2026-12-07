import { Context, DateTime, Effect, Schema } from "effect"
import { expect, expectTypeOf, test } from "vitest"
import * as Job from "../../../src/Job.js"
import * as Flow from "../../../src/JobFlow.js"
import * as Queue from "../../../src/JobQueue.js"
import { JobId } from "../../../src/JobId.js"
import {
  bindResults,
  encodeResult,
  makeReader,
  type RawResult
} from "../../../src/internal/flow/Results.js"

const id = Schema.decodeSync(JobId)("child-id")
const date = DateTime.makeUnsafe("2026-02-01T00:00:00.000Z")

test("declares an inert flow and binds distinct result types to aliases", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const queue = yield* Queue.make("children")
      const render = yield* Job.make({ name: "page.render", payload: Schema.String })
      const notify = yield* Job.make({ name: "page.notify", payload: Schema.String })
      const children = {
        render: { job: render, queue, result: Schema.DateTimeUtcFromString },
        notify: { job: notify, queue }
      }
      const flow = yield* Flow.make({
        name: "report.build",
        payload: Schema.String,
        children
      })
      expect(flow).toMatchObject({ name: "report.build", version: 1, join: "allSettled" })
      expectTypeOf(flow.version).toEqualTypeOf<1>()
      expectTypeOf(flow).not.toExtend<Job.JobDefinition>()
      expect(Object.isFrozen(flow.children.render.policy)).toBe(true)
      expect(Object.isFrozen(children.render)).toBe(false)
      class RenderResult extends Context.Service<RenderResult, DateTime.Utc>()(
        "tests/flow/RenderResult"
      ) {}
      class Notice extends Context.Service<Notice, true>()("tests/flow/Notice") {}
      const installed = Flow.handlers(flow, queue, {
        fanOut: () => Effect.succeed([]),
        collect: () => Effect.void,
        children: { render: () => RenderResult, notify: () => Effect.asVoid(Notice) }
      })
      expectTypeOf<Effect.Services<typeof installed>>().toEqualTypeOf<
        RenderResult | Notice
      >()
      yield* installed.pipe(
        Effect.provideService(RenderResult, date),
        Effect.provideService(Notice, true)
      )
      const encoded = yield* encodeResult(flow.children.render.result, date)
      const resultFor = (child: string): RawResult => ({
        childJobId: id,
        key: "k",
        ordinal: 0,
        outcome: "Completed",
        failureCode: null,
        encoded: child === "render" ? encoded : null
      })
      const results: Flow.Results<typeof children> = bindResults(
        flow.children,
        makeReader((request) =>
          Effect.succeed({ more: false, rows: [resultFor(request.child)] })
        )
      )
      const [rendered] = (yield* results.page({ child: "render" })).entries
      if (rendered?._tag !== "Completed") {
        throw new Error("expected a completed render")
      }
      expectTypeOf(rendered.result).toEqualTypeOf<DateTime.Utc>()
      expect(rendered.result).toEqual(date)
      const [notified] = (yield* results.page({ child: "notify" })).entries
      if (notified?._tag !== "Completed") {
        throw new Error("expected a completed notification")
      }
      expectTypeOf(notified.result).toEqualTypeOf<undefined>()
      expect(notified.result).toBeUndefined()
      // @ts-expect-error a caller cannot override the decoder
      const override = results.page({ child: "render", result: Schema.String })
      // @ts-expect-error unknown aliases are rejected
      const absent = results.page({ child: "unknown" })
      expect(yield* override.pipe(Effect.result)).toMatchObject({
        failure: { reason: "invalid-request" }
      })
      expect(yield* absent.pipe(Effect.result)).toMatchObject({
        failure: { reason: "invalid-request" }
      })
    })
  ))

test("rejects invalid aliases and incompatible result bindings", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const queue = yield* Queue.make("children")
      const job = yield* Job.make({ name: "page.render", payload: Schema.String })
      const options = {
        name: "report.build",
        version: 2,
        payload: Schema.String
      } as const
      const explicit = yield* Flow.make({
        ...options,
        children: { render: { job, queue } }
      })
      expectTypeOf(explicit.version).toEqualTypeOf<2>()
      const invalid = yield* Flow.make({
        ...options,
        children: { "bad alias": { job, queue } }
      }).pipe(Effect.result)
      expect(invalid).toMatchObject({ failure: { reason: "invalid-declaration" } })
      const wrong = yield* Flow.make({
        ...options,
        children: {
          render: { job, queue, result: Schema.String },
          other: { job, queue, result: Schema.Finite }
        }
      }).pipe(Effect.result)
      expect(wrong).toMatchObject({
        failure: { reason: "conflicting-result", alias: "other" }
      })
    })
  ))
