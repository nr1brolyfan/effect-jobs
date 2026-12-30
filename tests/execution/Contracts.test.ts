import { expect, it } from "@effect/vitest"
import * as Array from "effect/Array"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Number from "effect/Number"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import * as String from "effect/String"
import * as TestClock from "effect/testing/TestClock"
import { Job, Jobs, Retry } from "../../src/index.js"
import * as TestJobs from "../../src/TestJobs.js"

const Sum = Job.make("Sum", { input: Schema.Array(Schema.Int), success: Schema.Int })
const Empty = Job.make("Empty")

const SumV2 = Job.make("Sum", {
  version: 2,
  input: Schema.String,
  success: Schema.NumberFromString
})

const Negative = Job.make("Negative", { error: Schema.Literal("Rejected") })

const Arithmetic = Jobs.make("Arithmetic").pipe(Jobs.add(Sum), Jobs.add(SumV2), Jobs.add(Negative))
const App = Jobs.make("App").pipe(Jobs.add(Arithmetic), Jobs.add(Empty))

const handlers = Arithmetic.handlers(
  Sum.handle((input) => Effect.succeed(Number.sumAll(input))),
  SumV2.handle((input) => Effect.succeed(input.length)),
  Negative.handle(() => Effect.fail("Rejected" as const))
)

const layer = Layer.mergeAll(
  Jobs.client(App),
  Jobs.worker(
    handlers,
    Empty.handle(() => Effect.void)
  ),
  Jobs.Admin.layer
).pipe(Layer.provideMerge(TestJobs.layer))

it.effect(
  "separates schema versions, restores handles, returns decoded successes and typed domain errors",
  () =>
    Effect.gen(function* () {
      const a = yield* Sum.submit([1, 2, 3], { key: "order" })
      const b = yield* SumV2.submit("abc", { key: "order" })
      const empty = yield* Empty.submit()
      expect(empty.submission).toBe("Inserted")
      expect(yield* empty.exists).toBe(true)
      expect(yield* SumV2.run(a.id).exists).toBe(false)
      expect(yield* Sum.run("garbage").exists).toBe(false)
      expect(Sum.run(a.id)).not.toHaveProperty("submission")
      const failed = yield* Negative.submit()
      expect(a.id).not.toBe(b.id)
      expect((yield* a.status)._tag).toBe("Queued")
      expect((yield* Jobs.drain()).started).toBe(4)
      expect(yield* Sum.run(a.id).await).toBe(6)
      expect(yield* b.await).toBe(3)
      expect(yield* empty.await).toBeUndefined()
      expect(yield* Effect.flip(failed.await)).toBe("Rejected")
      expect((yield* Effect.flip(SumV2.run(a.id).status))._tag).toBe("NotFound")
      expect((yield* Effect.flip(Sum.run("garbage").status))._tag).toBe("NotFound")
      const events = yield* Stream.runCollect(a.events)
      expect(Array.map(events, (event) => event.state)).toEqual(["Queued", "Running", "Succeeded"])
      expect(yield* Stream.runCollect(a.eventsAfter(1))).toEqual(Array.drop(events, 1))
      expect(yield* Stream.runCollect(a.eventsAfter(3))).toEqual([])
      expect((yield* Effect.flip(Stream.runCollect(a.eventsAfter(4))))._tag).toBe("Invalid")
      const admin = yield* Jobs.Admin
      const failures = yield* Stream.runCollect(admin.runs({ job: Negative, status: "Failed" }))
      expect(Array.map(failures, (item) => item.id)).toEqual([failed.id])
    }).pipe(Effect.provide(layer))
)

it.effect(
  "deduplicates in the contract version, preserves the first schedule and never replaces an input",
  () =>
    Effect.gen(function* () {
      const input = [7]
      const a = yield* Sum.submit(input, { delay: "3 days", key: "tenant:1", priority: 1 })
      // oxlint-disable-next-line effect-jobs/no-mutation -- Change the caller's array to verify submission took a snapshot.
      input[0] = 4
      const retry = yield* Sum.submit([7], { key: "tenant:1", priority: 10 })
      expect(a.id).toBe(retry.id)
      expect([a.submission, retry.submission]).toEqual(["Inserted", "Existing"])
      expect((yield* retry.status).priority).toEqual(1)
      expect((yield* Effect.flip(Sum.submit([4], { key: "tenant:1" })))._tag).toBe("Conflict")
      expect((yield* Jobs.drain()).started).toBe(0)
      yield* TestClock.adjust("3 days")
      expect((yield* Jobs.drain()).started).toBe(1)
      expect(yield* a.await).toBe(7)
      expect((yield* Sum.submit([7], { key: "tenant:1" })).id).toBe(a.id)
    }).pipe(Effect.provide(layer))
)

it.effect("rejects malformed or oversized submissions before any write", () =>
  Effect.gen(function* () {
    const invalid = [
      Sum.submit([0.5]),
      Sum.submit([], { key: "" }),
      Sum.submit([], { priority: Infinity }),
      Sum.submit([], { metadata: { note: String.repeat("x", 4096) } }),
      Sum.submit([], { deadline: 0 }),
      Sum.submit([], { delay: "1 nano" }),
      Sum.submit([], { delay: "-1 seconds" }),
      Sum.submit([], { delay: 50, deadline: 25 }),
      SumV2.submit(String.repeat("💥", 20_000))
    ]

    yield* Effect.forEach(
      invalid,
      (effect) => Effect.map(Effect.flip(effect), (error) => expect(error._tag).toBe("Invalid")),
      { discard: true }
    )

    const admin = yield* Jobs.Admin
    expect(yield* Stream.runCollect(admin.runs())).toEqual([])
  }).pipe(Effect.provide(layer))
)

it.effect("requires a transaction when configured and rolls back a caught integrity conflict", () =>
  Effect.gen(function* () {
    const owner = yield* Jobs.Store

    const joined = Jobs.client(App, { mode: "joined" }).pipe(Layer.provide(Layer.succeed(Jobs.Store, owner)))

    const missing = yield* Effect.flip(Empty.submit().pipe(Effect.provide(joined)))
    expect(missing._tag).toBe("TransactionRequired")
    const original = yield* Sum.submit([1], { key: "conflict" })

    const transaction = Jobs.transaction(
      Effect.gen(function* () {
        yield* Empty.submit()
        yield* Effect.ignore(Sum.submit([2], { key: "conflict" }))
      })
    )

    expect(yield* Effect.flip(transaction)).toMatchObject({
      _tag: "TransactionRequired",
      reason: "rollback-only"
    })

    const businessFailure = Jobs.transaction(Effect.andThen(Empty.submit(), Effect.fail("rollback")))
    expect(yield* Effect.flip(businessFailure)).toBe("rollback")
    const successful = yield* Jobs.transaction(Empty.submit())
    const admin = yield* Jobs.Admin
    const rows = yield* Stream.runCollect(admin.runs())
    expect(Array.map(rows, (row) => row.id)).toEqual([original.id, successful.id])
  }).pipe(Effect.provide(layer))
)

it.effect("rolls a nested scope back independently and rejects a handle outside its catalog", () =>
  Effect.gen(function* () {
    const pair = yield* Jobs.transaction(
      Effect.gen(function* () {
        const first = yield* Empty.submit()

        yield* Effect.ignore(
          Jobs.transaction(Effect.andThen(Sum.submit([5]), Effect.fail("cancel savepoint")))
        )

        const second = yield* Empty.submit()

        return [first.id, second.id]
      })
    )

    const admin = yield* Jobs.Admin
    const rows = yield* Stream.runCollect(admin.runs())
    expect(Array.map(rows, (row) => row.id)).toEqual(pair)
    const sameName = Job.make("Empty")
    expect((yield* Effect.flip(sameName.submit()))._tag).toBe("Invalid")

    const caught = Jobs.transaction(
      Effect.gen(function* () {
        yield* Empty.submit()
        yield* Effect.ignore(sameName.submit())
      })
    )

    expect(yield* Effect.flip(caught)).toMatchObject({ reason: "rollback-only" })
    expect(yield* Stream.runCollect(admin.runs())).toEqual(rows)
  }).pipe(Effect.provide(layer))
)

it.effect("rejects malformed schedules from untyped callers without changing the run", () =>
  Effect.gen(function* () {
    // @ts-expect-error JavaScript can supply both scheduling options
    const ambiguous = yield* Effect.flip(Empty.submit(undefined, { at: 100, delay: 1 }))
    expect(ambiguous).toMatchObject({ _tag: "Invalid", field: "delay/at" })
    // @ts-expect-error JSON can supply null instead of a duration
    const invalid = yield* Effect.flip(Empty.submit(undefined, { delay: null }))
    expect(invalid).toMatchObject({ _tag: "Invalid", field: "delay" })
    const handle = yield* Empty.submit(undefined, { at: 100 })
    const before = yield* handle.status
    // @ts-expect-error rescheduling requires exactly one time
    const missing = yield* Effect.flip(handle.reschedule({}))
    expect(missing).toMatchObject({ _tag: "Invalid", field: "delay/at" })
    // @ts-expect-error rescheduling also rejects both fields
    const both = yield* Effect.flip(handle.reschedule({ at: 150, delay: 1 }))
    expect(both).toMatchObject({ _tag: "Invalid", field: "delay/at" })
    expect(yield* handle.status).toEqual(before)
  }).pipe(Effect.provide(layer))
)

it.effect("rejects unknown client modes at installation", () =>
  Effect.gen(function* () {
    // @ts-expect-error untyped callers can pass an unsupported mode
    const client = Jobs.client(Empty, { mode: "automatic" }).pipe(Layer.provide(TestJobs.layer))
    const error = yield* Effect.flip(Empty.submit().pipe(Effect.provide(client)))
    expect(error).toMatchObject({ _tag: "Invalid", field: "mode" })
  })
)

it.effect("fails installation for duplicate bindings, invalid policies or unsupported names", () =>
  Effect.gen(function* () {
    const duplicate = Empty.handle(() => Effect.void)

    const layers = [
      // @ts-expect-error untyped callers must also get a runtime refusal
      Jobs.worker(duplicate, duplicate),
      Jobs.worker(Empty.handle(() => Effect.void, { timeout: Infinity })),
      Jobs.worker(
        // @ts-expect-error the algorithm is also checked at runtime
        Empty.handle(() => Effect.void, { rateLimit: { limit: 1, per: 10, algorithm: "unknown" } })
      ),
      Jobs.worker(Empty.handle(() => Effect.void, { rateLimit: { limit: 1, per: 10, burst: 2 } })),
      Jobs.worker(duplicate, { capacity: 0 }),
      Jobs.worker(duplicate, { lease: 100, heartbeat: 100 }),
      Jobs.worker(Empty.handle(() => Effect.void, { retry: Retry.fixed({ attempts: 0, delay: 0 }) })),
      Jobs.worker(Job.make("invalid:job").handle(() => Effect.void))
    ]

    yield* Effect.forEach(
      layers,
      (worker) =>
        Effect.gen(function* () {
          const error = yield* Effect.flip(
            Jobs.drain().pipe(Effect.provide(worker.pipe(Layer.provide(TestJobs.layer))))
          )

          expect(error._tag).toBe("Invalid")
        }),
      { discard: true }
    )
  })
)
