import * as NodeRuntime from "@effect/platform-node/NodeRuntime"
import { Jobs } from "effect-jobs"
import * as TestJobs from "effect-jobs/testing"
import * as Array from "effect/Array"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { assert } from "vitest"
import { first } from "../../examples/docs/orders/First.ts"
import { Report, ReportWorker, request, Stock } from "../../examples/docs/ReportWorkflow.ts"

const catalog = Jobs.make("Reports").pipe(Jobs.add(Report), Jobs.add(Stock))
const local = Layer.merge(Jobs.client(catalog), ReportWorker).pipe(Layer.provide(TestJobs.layer))

const verify = Effect.gen(function* () {
  const report = yield* request("west")
  assert.strictEqual((yield* request("west")).id, report.id)
  const conflict = yield* Effect.flip(Report.submit([7], { key: "west" }))
  assert.strictEqual(conflict._tag, "Conflict")
  const parent = yield* Stock.submit()

  yield* Effect.forEach(Array.range(1, 4), () => Jobs.drain({ limit: 5 }), { discard: true })

  assert.strictEqual(yield* report.await, 5)
  assert.deepEqual(yield* parent.await, [5, 7])
})

NodeRuntime.runMain(
  Effect.gen(function* () {
    assert.strictEqual(yield* first, "Receipt for 041")
    yield* verify.pipe(Effect.provide(local))
  }).pipe(Effect.timeout("10 seconds"))
)
