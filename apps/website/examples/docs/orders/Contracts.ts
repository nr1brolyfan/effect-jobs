import { Job, Jobs } from "effect-jobs"
import * as Schema from "effect/Schema"

// #region contract
const Order = Schema.Struct({ orderId: Schema.NonEmptyString })
export const Confirm = Job.make("Confirm", {
  input: Order,
  success: Schema.String,
  queue: "orders"
})
// #endregion contract

// #region catalog
export const Invoice = Job.make("Invoice", { input: Order })
export const Deliver = Job.make("Deliver", { input: Order })
export const Orders = Jobs.make("Orders").pipe(Jobs.add(Confirm), Jobs.add(Invoice), Jobs.add(Deliver))
// #endregion catalog
