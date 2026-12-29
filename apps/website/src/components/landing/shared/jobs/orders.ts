import { Schema } from "effect"
import { Job } from "effect-jobs"

// #region shared
export const Confirm = Job.make("Confirm", {
  queue: "orders",
  input: Schema.Struct({
    orderId: Schema.NonEmptyString
  })
})
// #endregion shared
