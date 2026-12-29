import { Cause, Duration, Effect, Layer, Schema, Stream } from "effect"
import { TestClock } from "effect/testing"
import { expect, it } from "vitest"
import { Job, Jobs, Retry } from "../../src/index.js"
import * as TestJobs from "../../src/TestJobs.js"

const Work = Job.make("Work", { input: Schema.String })
const live = Jobs.client(Work).pipe(Layer.provideMerge(TestJobs.layer), Layer.provideMerge(TestClock.layer()))

it("keeps opaque keys distinct and resolves simultaneous conflicting writers to one input", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const keys = ["a", "A", " a", "a ", "é", "e\u0301", "a@1:b", "a:b@1", "__proto__", "x".repeat(256)]
      const handles = yield* Effect.forEach(keys, (key) => Work.submit("same", { key }))
      expect(new Set(handles.map((handle) => handle.id)).size).toBe(keys.length)

      for (const key of ["", "PRIVATE\0key", "x".repeat(257)]) {
        const error = yield* Effect.flip(Work.submit("same", { key }))
        expect(error).toMatchObject({ _tag: "Invalid", field: "key" })
        expect(JSON.stringify(error)).not.toContain("PRIVATE")
      }

      const submit = (value: string) => Work.submit(value, { key: "shared" })

      const results = yield* Effect.forEach(["a", "b", "a", "b"], (value) => Effect.result(submit(value)), {
        concurrency: "unbounded"
      })

      const winner = results.flatMap((result) => (result._tag === "Success" ? [result.success.id] : []))
      expect(winner).toHaveLength(2)
      expect(winner[0]).toBe(winner[1])
      expect(results[0]?._tag).toBe(results[2]?._tag)
      expect(results[1]?._tag).toBe(results[3]?._tag)

      for (const result of results) {
        if (result._tag === "Failure") {
          expect(result.failure).toMatchObject({ _tag: "Conflict", reason: "key" })
        }
      }
    }).pipe(Effect.provide(live))
  ))

it("validates the name and version at client installation, including the last valid values", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const install = (name: string, version: number) =>
        Effect.void.pipe(Effect.provide(Jobs.client(Job.make(name, { version }))))

      yield* install("A".repeat(128), 2_147_483_647)

      for (const name of ["", "1job", "a@2", "A".repeat(129)]) {
        expect(yield* Effect.flip(install(name, 1))).toMatchObject({ _tag: "Invalid", field: "job" })
      }

      for (const version of [0, 1.5, 2_147_483_648, Infinity]) {
        expect(yield* Effect.flip(install("A", version))).toMatchObject({ _tag: "Invalid", field: "job" })
      }
    }).pipe(Effect.provide(TestJobs.layer))
  ))

it("enforces UTF-8 metadata size, signed priorities, and the maximum storage timestamp", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const maximum = 253_402_300_799_999
      // Eight bytes for {"x":""}, plus 4,088 bytes of UTF-8.
      const x = "é".repeat(2044)
      const last = yield* Work.submit("a", { metadata: { x }, priority: 2_147_483_647, at: maximum })
      expect(yield* last.status).toMatchObject({ availableAt: maximum, priority: 2_147_483_647 })
      const first = yield* Work.submit("b", { priority: -2_147_483_648, at: 0 })
      expect(yield* first.status).toMatchObject({ availableAt: 0, priority: -2_147_483_648 })
      yield* TestClock.adjust(1)

      for (const options of [
        { metadata: { x: x + "a" } },
        { priority: 2_147_483_648 },
        { priority: -2_147_483_649 },
        { at: maximum + 1 },
        { at: -1 },
        { delay: maximum },
        { delay: Duration.infinity }
      ]) {
        expect((yield* Effect.flip(Work.submit("invalid", options)))._tag).toBe("Invalid")
      }

      expect(yield* (yield* Jobs.Store).pendingRoutes([Work], 10)).toHaveLength(2)
    }).pipe(Effect.provide(live))
  ))

it("distinguishes mixed failures from retryable domain failures and bounds output diagnostics", () => {
  const task = Job.make("Task", { input: Schema.String, success: Schema.String, error: Schema.String })
  const privateValue = "PRIVATE".repeat(10_000)
  const mixed = Cause.fromReasons([...Cause.fail("rejected").reasons, ...Cause.die(privateValue).reasons])

  const handler = task.handle(
    (input) => {
      if (input === "mixed") {
        return Effect.failCause(mixed)
      }

      return input === "success" ? Effect.succeed(privateValue) : Effect.fail(privateValue)
    },
    { retry: Retry.immediate({ attempts: 3 }) }
  )

  const services = Layer.merge(Jobs.client(task), Jobs.worker(handler)).pipe(Layer.provide(TestJobs.layer))

  return Effect.runPromise(
    Effect.gen(function* () {
      for (const input of ["mixed", "success", "failure"]) {
        const handle = yield* task.submit(input)
        expect(yield* Jobs.drain()).toMatchObject({ started: 1, settled: 1 })

        expect(yield* Effect.flip(handle.await)).toMatchObject({
          _tag: "RunFailed",
          reason: input === "mixed" ? "Defected" : "InvalidData"
        })

        expect(JSON.stringify(yield* Stream.runCollect(handle.events))).not.toContain("PRIVATE")
      }
    }).pipe(Effect.provide(services))
  )
})
