import { expect, it } from "@effect/vitest"
import * as Array from "effect/Array"
import * as Cause from "effect/Cause"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Match from "effect/Match"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import * as String from "effect/String"
import * as TestClock from "effect/testing/TestClock"
import { Job, Jobs, Retry } from "../../src/index.js"
import * as TestJobs from "../../src/TestJobs.js"

const stringify = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))
const Work = Job.make("Work", { input: Schema.String })
const live = Jobs.client(Work).pipe(Layer.provideMerge(TestJobs.layer))

it.effect("keeps opaque keys distinct and resolves simultaneous conflicting writers to one input", () =>
  Effect.gen(function* () {
    const keys = [
      "a",
      "A",
      " a",
      "a ",
      "é",
      "e\u0301",
      "a@1:b",
      "a:b@1",
      "__proto__",
      String.repeat("x", 256)
    ]

    const handles = yield* Effect.forEach(keys, (key) => Work.submit("same", { key }))
    expect(new Set(Array.map(handles, (handle) => handle.id)).size).toBe(keys.length)

    yield* Effect.forEach(
      ["", "PRIVATE\0key", String.repeat("x", 257)],
      (key) =>
        Effect.gen(function* () {
          const error = yield* Effect.flip(Work.submit("same", { key }))
          expect(error).toMatchObject({ _tag: "Invalid", field: "key" })
          expect(yield* stringify(error)).not.toContain("PRIVATE")
        }),
      { discard: true }
    )

    const submit = (value: string) => Work.submit(value, { key: "shared" })

    const results = yield* Effect.forEach(["a", "b", "a", "b"], (value) => Effect.result(submit(value)), {
      concurrency: "unbounded"
    })

    const [successes, failures] = Array.separate(results)
    const winner = Array.map(successes, (handle) => handle.id)
    expect(winner).toHaveLength(2)
    expect(winner[0]).toBe(winner[1])
    expect(results[0]?._tag).toBe(results[2]?._tag)
    expect(results[1]?._tag).toBe(results[3]?._tag)

    Array.forEach(failures, (failure) => {
      expect(failure).toMatchObject({ _tag: "Conflict", reason: "key" })
    })
  }).pipe(Effect.provide(live))
)

it.effect("validates the name and version at client installation, including the last valid values", () =>
  Effect.gen(function* () {
    const install = (name: string, version: number) =>
      Effect.void.pipe(Effect.provide(Jobs.client(Job.make(name, { version }))))

    yield* install(String.repeat("A", 128), 2_147_483_647)

    yield* Effect.forEach(
      ["", "1job", "a@2", String.repeat("A", 129)],
      (name) =>
        Effect.gen(function* () {
          expect(yield* Effect.flip(install(name, 1))).toMatchObject({
            _tag: "Invalid",
            field: "job"
          })
        }),
      { discard: true }
    )

    yield* Effect.forEach(
      [0, 1.5, 2_147_483_648, Infinity],
      (version) =>
        Effect.gen(function* () {
          expect(yield* Effect.flip(install("A", version))).toMatchObject({
            _tag: "Invalid",
            field: "job"
          })
        }),
      { discard: true }
    )
  }).pipe(Effect.provide(TestJobs.layer))
)

it.effect("enforces UTF-8 metadata size, signed priorities, and the maximum storage timestamp", () =>
  Effect.gen(function* () {
    const maximum = 253_402_300_799_999
    // Eight bytes for {"x":""}, plus 4,088 bytes of UTF-8.
    const x = String.repeat("é", 2044)

    const last = yield* Work.submit("a", {
      metadata: { x },
      priority: 2_147_483_647,
      at: maximum
    })

    expect(yield* last.status).toMatchObject({ availableAt: maximum, priority: 2_147_483_647 })
    const first = yield* Work.submit("b", { priority: -2_147_483_648, at: 0 })
    expect(yield* first.status).toMatchObject({ availableAt: 0, priority: -2_147_483_648 })
    yield* TestClock.adjust(1)

    yield* Effect.forEach(
      [
        { metadata: { x: x + "a" } },
        { priority: 2_147_483_648 },
        { priority: -2_147_483_649 },
        { at: maximum + 1 },
        { at: -1 },
        { delay: maximum },
        { delay: Duration.infinity }
      ],
      (options) =>
        Effect.gen(function* () {
          expect((yield* Effect.flip(Work.submit("invalid", options)))._tag).toBe("Invalid")
        }),
      { discard: true }
    )

    expect(yield* (yield* Jobs.Store).pendingRoutes([Work], 10)).toHaveLength(2)
  }).pipe(Effect.provide(live))
)

it.effect("distinguishes mixed failures from retryable domain failures and bounds output diagnostics", () => {
  const task = Job.make("Task", {
    input: Schema.String,
    success: Schema.String,
    error: Schema.String
  })

  const privateValue = String.repeat("PRIVATE", 10_000)
  const mixed = Cause.fromReasons([...Cause.fail("rejected").reasons, ...Cause.die(privateValue).reasons])

  const handler = task.handle(
    (input) =>
      Match.value(input).pipe(
        Match.when("mixed", () => Effect.failCause(mixed)),
        Match.when("success", () => Effect.succeed(privateValue)),
        Match.orElse(() => Effect.fail(privateValue))
      ),
    { retry: Retry.immediate({ attempts: 3 }) }
  )

  const services = Layer.merge(Jobs.client(task), Jobs.worker(handler)).pipe(Layer.provide(TestJobs.layer))

  return Effect.gen(function* () {
    yield* Effect.forEach(
      [
        ["mixed", "Defected"],
        ["success", "InvalidData"],
        ["failure", "InvalidData"]
      ] as const,
      ([input, reason]) =>
        Effect.gen(function* () {
          const handle = yield* task.submit(input)
          expect(yield* Jobs.drain()).toMatchObject({ started: 1, settled: 1 })

          expect(yield* Effect.flip(handle.await)).toMatchObject({
            _tag: "RunFailed",
            reason
          })

          expect(yield* stringify(yield* Stream.runCollect(handle.events))).not.toContain("PRIVATE")
        }),
      { discard: true }
    )
  }).pipe(Effect.provide(services))
})
