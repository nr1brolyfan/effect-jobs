import { Job, Jobs } from "effect-jobs"
import * as TestJobs from "effect-jobs/testing"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { Confirm } from "./Contracts.js"

// #region handler
export const confirmation = Confirm.handle((order) =>
  Effect.gen(function* () {
    const run = yield* Job.Current
    yield* run.checkCancellation

    return `Receipt for ${order.orderId}`
  })
)
// #endregion handler

// #region request
export const request = Effect.gen(function* () {
  const run = yield* Confirm.submit({ orderId: "041" }, { key: "order:041" })
  yield* Jobs.drain({ limit: 1 })

  return yield* run.await
})
// #endregion request

// #region composition
const Local = Layer.merge(Jobs.client(Confirm), Jobs.worker(confirmation)).pipe(Layer.provide(TestJobs.layer))

export const first = request.pipe(Effect.provide(Local))
// #endregion composition
