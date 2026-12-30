import { assert } from "chai"
import { Job, Jobs, Run } from "effect-jobs"
import * as TestJobs from "effect-jobs/testing"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import * as TestClock from "effect/testing/TestClock"

const Task = Job.make("Clock")

const layer = Layer.merge(Jobs.client(Task), Jobs.worker(Task.handle(() => Effect.void))).pipe(
  Layer.provide(TestJobs.layer),
  Layer.provideMerge(TestClock.layer())
)

// oxlint-disable-next-line effect-jobs/no-run-effect -- Entry point of the Node and Bun consumer.
const check = Effect.runPromise(
  Effect.gen(function* () {
    yield* TestClock.adjust(100)
    const first = yield* Task.submit(undefined, { key: "once", delay: 500 })
    const scheduled = yield* first.status
    const created: number = scheduled.createdAt
    assert.strictEqual(created, 100)
    assert.strictEqual(scheduled.availableAt, 600)
    assert.strictEqual(Schema.is(Run.Status)({ ...scheduled, createdAt: null }), false)
    yield* TestClock.adjust(499)
    assert.strictEqual((yield* Task.submit(undefined, { key: "once" })).id, first.id)
    assert.strictEqual((yield* Jobs.drain()).started, 0)
    yield* TestClock.adjust(1)
    assert.strictEqual((yield* Jobs.drain()).started, 1)
    const done = yield* Task.run(first.id).status
    assert.strictEqual(done._tag, "Succeeded")
    assert.strictEqual(done.firstAttemptAt, 600)
    assert.strictEqual(done.createdAt, created)
  }).pipe(Effect.provide(layer))
)

// oxlint-disable-next-line effect-jobs/no-await -- Wait for the standalone check before exiting.
await check
