import { Job, Jobs } from "effect-jobs"
import * as Schema from "effect/Schema"

const order = Schema.Struct({ order: Schema.String.check(Schema.isBetweenLength(1, 64)) })

export const Email = Job.make("orders.email", {
  input: order,
  queue: "notifications",
  success: Schema.Literal("Delivered")
})

export const Charge = Job.make("orders.charge", {
  input: order,
  queue: "payments",
  error: Schema.Literal("Declined")
})

export const Export = Job.make("orders.export", {
  input: order,
  queue: "reports",
  success: Schema.Int
})

export const catalog = Jobs.make("storefront").pipe(Jobs.add(Email), Jobs.add(Charge), Jobs.add(Export))
