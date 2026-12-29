import assert from "node:assert/strict"
import { Effect, Layer } from "effect"
import { Jobs } from "effect-jobs"
import * as TestJobs from "effect-jobs/testing"
import { first } from "../../examples/docs/orders/First.js"
import { Report, ReportWorker, request, Stock } from "../../examples/docs/ReportWorkflow.js"

const catalog = Jobs.make("Reports").pipe(Jobs.add(Report), Jobs.add(Stock))
const local = Layer.merge(Jobs.client(catalog), ReportWorker).pipe(Layer.provide(TestJobs.layer))

const verify = Effect.gen(function* () {
  const report = yield* request("west")
  assert.equal((yield* request("west")).id, report.id)
  const conflict = yield* Effect.flip(Report.submit([7], { key: "west" }))
  assert.equal(conflict._tag, "Conflict")
  const parent = yield* Stock.submit()

  for (let pass = 0; pass < 4; pass++) {
    yield* Jobs.drain({ limit: 5 })
  }

  assert.equal(yield* report.await, 5)
  assert.deepEqual(yield* parent.await, [5, 7])
})

await Effect.runPromise(
  Effect.gen(function* () {
    assert.equal(yield* first, "Receipt for 041")
    yield* verify.pipe(Effect.provide(local))
  }).pipe(Effect.timeout("10 seconds"))
)
