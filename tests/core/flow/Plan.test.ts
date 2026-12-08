import { Context, DateTime, Effect, Schema, SchemaGetter } from "effect"
import { expect, it } from "vitest"
import * as Job from "../../../src/Job.js"
import { JobId } from "../../../src/JobId.js"
import { SlotName } from "../../../src/JobIdentity.js"
import { defaultPolicy } from "../../../src/JobPolicy.js"
import * as JobQueue from "../../../src/JobQueue.js"
import {
  makePlan,
  maximumChildren,
  maximumPlanBytes
} from "../../../src/internal/flow/Plan.js"

const parentId = Schema.decodeSync(JobId)("parent-a")
const renderDate = DateTime.makeUnsafe("2026-12-01T00:00:00.000Z")
const fixture = Effect.gen(function* () {
  const render = yield* Job.make({
    name: "reports.render",
    version: 2,
    payload: Schema.String
  })
  const index = yield* Job.make({
    name: "reports.index",
    payload: Schema.DateTimeUtcFromString
  })
  const renderQueue = yield* JobQueue.make("render")
  const indexQueue = yield* JobQueue.make("index")
  return {
    a: { job: render, queue: renderQueue, policy: defaultPolicy },
    "a.b": { job: index, queue: indexQueue, policy: defaultPolicy }
  }
})

it("prepares an empty plan or a complete ordered plan with stable identities and canonical wire payloads", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const bindings = yield* fixture
      const { builder, prepare } = makePlan(bindings)
      expect(yield* prepare(parentId, [])).toEqual([])
      const groups = [
        builder.group("a.b", [{ key: "c", payload: renderDate }]),
        builder.group("a", [
          { key: "b.c", payload: "render" },
          { key: "c", payload: "also render" }
        ])
      ]
      const children = yield* prepare(parentId, groups)
      expect(children.map((child) => child.ordinal)).toEqual([0, 1, 2])
      expect(children.map((child) => child.catalog)).toEqual([
        { queue: "index", name: "reports.index", version: 1 },
        { queue: "render", name: "reports.render", version: 2 },
        { queue: "render", name: "reports.render", version: 2 }
      ])
      const producers = children.map((child) => child.producer)
      expect(producers).toEqual([
        { operation: "effect-jobs.flow-child", operationId: parentId, slot: "c3.a.b.c" },
        { operation: "effect-jobs.flow-child", operationId: parentId, slot: "c1.a.b.c" },
        { operation: "effect-jobs.flow-child", operationId: parentId, slot: "c1.a.c" }
      ])
      expect((yield* prepare(parentId, groups)).map((child) => child.producer)).toEqual(
        producers
      )
      const decoder = new TextDecoder()
      expect(children.map((child) => decoder.decode(child.encoded.payloadBytes))).toEqual(
        ['"2026-12-01T00:00:00.000Z"', '"render"', '"also render"']
      )
    })
  ))

it("does not accept duplicate memberships, duplicate aliases, or tokens from another invocation", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const bindings = yield* fixture
      const { builder, prepare } = makePlan(bindings)
      const group = builder.group("a", [{ key: "0", payload: "page" }])
      const other = makePlan(bindings).builder.group("a.b", [])
      const tests = [
        { groups: [group, builder.group("a", [])], reason: "duplicate-alias" },
        {
          groups: [
            builder.group("a", [
              { key: "0", payload: "a" },
              { key: "0", payload: "b" }
            ])
          ],
          reason: "duplicate-key"
        },
        { groups: [group, other], reason: "invalid-group" },
        { groups: [group, { alias: "a.b", items: [] }], reason: "invalid-group" }
      ]
      yield* Effect.forEach(
        tests,
        (test) =>
          Effect.gen(function* () {
            const result = yield* prepare(parentId, test.groups).pipe(Effect.result)
            expect(result).toMatchObject({
              failure: { _tag: "InvalidFlowPlan", reason: test.reason }
            })
          }),
        { discard: true }
      )
    })
  ))

it("enforces alias/payload correlation statically and validates values at runtime", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { builder, prepare } = makePlan(yield* fixture)
      // @ts-expect-error an undeclared alias must be rejected
      const unknown = builder.group("constructor", [])
      expect(yield* prepare(parentId, [unknown]).pipe(Effect.result)).toMatchObject({
        failure: { reason: "invalid-group" }
      })
      const badPayload = builder.group("a.b", [
        // @ts-expect-error this alias requires a decoded DateTime, not wire text
        { key: "1", payload: "2026-12-01T00:00:00Z" }
      ])
      expect(yield* prepare(parentId, [badPayload]).pipe(Effect.result)).toMatchObject({
        failure: { _tag: "JobPayloadCodecError" }
      })
      const badKey = builder.group("a", [
        { key: "confidential\n", payload: "confidential" }
      ])
      const result = yield* prepare(parentId, [badKey]).pipe(Effect.result)
      expect(result).toMatchObject({ failure: { reason: "invalid-items" } })
      expect(JSON.stringify(result)).not.toContain("confidential")
    })
  ))

it("accepts the exact row ceiling and the longest membership slot, but not one extra row", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { a, ...bindings } = yield* fixture
      const long = "a".repeat(60)
      const rows = Array.from({ length: maximumChildren - 1 }, (_, index) => ({
        key: String(index),
        payload: renderDate
      }))
      const longAlias = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      const { builder, prepare } = makePlan({ ...bindings, [longAlias]: a })
      const one = builder.group(longAlias, [{ key: long, payload: "first" }])
      const total = yield* prepare(parentId, [one, builder.group("a.b", rows)])
      expect(total).toHaveLength(maximumChildren)
      expect(total[0]?.producer.slot).toHaveLength(125)
      expect(Schema.is(SlotName)(total[0]?.producer.slot)).toBe(true)
      expect(
        yield* prepare(parentId, [builder.group("a.b", [...rows, ...rows])]).pipe(
          Effect.result
        )
      ).toMatchObject({
        failure: { reason: "too-many-children" }
      })
      expect(
        yield* prepare(parentId, [
          one,
          builder.group("a.b", [...rows, { key: "extra", payload: renderDate }])
        ]).pipe(Effect.result)
      ).toMatchObject({ failure: { reason: "too-many-children" } })
    })
  ))

it("counts encoded UTF-8 bytes and stops encoding after the first over-budget child", () => {
  class Encoding extends Context.Service<Encoding, (text: string) => string>()(
    "tests/flow/Encoding"
  ) {}
  return Effect.runPromise(
    Effect.gen(function* () {
      const bindings = yield* fixture
      const payload = Schema.String.pipe(
        Schema.decodeTo(Schema.String, {
          decode: SchemaGetter.passthrough(),
          encode: SchemaGetter.transformEffect((text) =>
            Effect.map(Encoding, (encode) => encode(text))
          )
        })
      )
      const job = yield* Job.make({ name: "reports.encode", payload })
      const { builder, prepare } = makePlan({ text: { ...bindings.a, job } })
      const items = Array.from({ length: 6 }, (_, index) => ({
        key: String(index),
        payload: "é".repeat(30_000)
      }))
      const four = builder.group("text", items.slice(0, 4))
      const six = builder.group("text", items)
      let encoded = 0
      const record = (text: string) => {
        encoded++
        return text
      }
      const children = yield* prepare(parentId, [four]).pipe(
        Effect.provideService(Encoding, record)
      )
      const bytes = children.reduce(
        (sum, child) =>
          sum +
          child.encoded.payloadBytes.byteLength +
          child.encoded.semanticProjectionBytes.byteLength +
          child.alias.length +
          child.key.length,
        0
      )
      expect(bytes).toBeGreaterThan(480_000)
      expect(bytes).toBeLessThan(maximumPlanBytes)
      encoded = 0
      const result = yield* prepare(parentId, [six]).pipe(
        Effect.provideService(Encoding, record),
        Effect.result
      )
      expect(result).toMatchObject({ failure: { reason: "plan-too-large" } })
      expect(encoded).toBe(5)
    })
  )
})
