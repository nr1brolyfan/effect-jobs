import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Match from "effect/Match"
import * as Schema from "effect/Schema"
import * as String from "effect/String"
import { Job, Jobs, Trigger } from "../../src/index.js"
import * as TestJobs from "../../src/TestJobs.js"

const Work = Job.make("Work", { input: Schema.String })
const handler = Work.handle(() => Effect.void)

it.effect("rejects unpaired surrogates in worker and static trigger IDs at installation", () =>
  Effect.gen(function* () {
    yield* Effect.forEach(
      ["\uD800x", "x\uDFFF"],
      (id) =>
        Effect.gen(function* () {
          const worker = Jobs.worker(handler, { id })

          expect(yield* Effect.flip(Layer.build(worker))).toMatchObject({
            _tag: "Invalid",
            field: "worker"
          })

          const trigger = Trigger.make(id, { job: Work, input: "work", every: "1 hour" })
          expect((yield* Effect.flip(Layer.build(Jobs.worker(handler, trigger))))._tag).toBe("Invalid")
        }),
      { discard: true }
    )
  }).pipe(Effect.provide(TestJobs.layer))
)

it.effect("rejects malformed routing keys before a claim and preserves paired surrogates", () =>
  Effect.gen(function* () {
    const key = String.repeat("📨", 128)
    const valid = yield* Work.submit(key, { key })
    const badConcurrency = yield* Work.submit("concurrency")
    const badRate = yield* Work.submit("rate")

    const route = Work.handle(() => Effect.void, {
      concurrency: {
        limit: 1,
        key: (value) =>
          Match.value(value).pipe(
            Match.when("concurrency", () => "\uD800"),
            Match.orElse(() => value)
          )
      },
      rateLimit: {
        limit: 1,
        per: "1 second",
        key: (value) =>
          Match.value(value).pipe(
            Match.when("rate", () => "\uDFFF"),
            Match.orElse(() => value)
          )
      }
    })

    const report = yield* Jobs.drain().pipe(Effect.provide(Jobs.worker(route, { id: key })))
    expect(report.started).toBe(1)
    expect((yield* valid.status)._tag).toBe("Succeeded")

    yield* Effect.forEach(
      [badConcurrency, badRate],
      (run) =>
        Effect.gen(function* () {
          expect(yield* run.status).toMatchObject({
            _tag: "Failed",
            failure: "InvalidData",
            attempt: 0
          })
        }),
      { discard: true }
    )
  }).pipe(Effect.provide(Jobs.client(Work).pipe(Layer.provideMerge(TestJobs.layer))))
)
