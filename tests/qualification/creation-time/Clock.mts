import assert from "node:assert/strict"
import { Effect, Layer, Schema } from "effect"
import { Job, Jobs, Run } from "effect-jobs"
import * as TestJobs from "effect-jobs/testing"
import { TestClock } from "effect/testing"

const Task = Job.make("Clock")

const layer = Layer.merge(Jobs.client(Task), Jobs.worker(Task.handle(() => Effect.void))).pipe(
  Layer.provide(TestJobs.layer),
  Layer.provideMerge(TestClock.layer())
)

await Effect.runPromise(
  Effect.gen(function* () {
    yield* TestClock.adjust(100)
    const first = yield* Task.submit(undefined, { key: "once", delay: 500 })
    const scheduled = yield* first.status
    const created: number = scheduled.createdAt
    assert.equal(created, 100)
    assert.equal(scheduled.availableAt, 600)
    assert.equal(Schema.is(Run.Status)({ ...scheduled, createdAt: null }), false)
    yield* TestClock.adjust(499)
    assert.equal((yield* Task.submit(undefined, { key: "once" })).id, first.id)
    assert.equal((yield* Jobs.drain()).started, 0)
    yield* TestClock.adjust(1)
    assert.equal((yield* Jobs.drain()).started, 1)
    const done = yield* Task.run(first.id).status
    assert.equal(done._tag, "Succeeded")
    assert.equal(done.firstAttemptAt, 600)
    assert.equal(done.createdAt, created)
  }).pipe(Effect.provide(layer))
)
