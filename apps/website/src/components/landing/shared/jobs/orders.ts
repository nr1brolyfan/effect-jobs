import { Job } from "effect-jobs"
import * as Schema from "effect/Schema"

// #region shared
export const Confirm = Job.make("Confirm", {
  queue: "orders",
  input: Schema.Struct({
    orderId: Schema.NonEmptyString
  })
})
// #endregion shared
