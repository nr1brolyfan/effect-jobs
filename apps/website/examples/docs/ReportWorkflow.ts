import { Job, Jobs, Policy, Retry, Trigger } from "effect-jobs"
import * as WorkflowJob from "effect-jobs/workflow"
import * as Effect from "effect/Effect"
import * as Number from "effect/Number"
import * as Schema from "effect/Schema"

export const Report = Job.make("Report", {
  input: Schema.Array(Schema.Int),
  success: Schema.Int
})

// #region handler
const reports = Policy.make("reports", {
  concurrency: 2,
  rateLimit: { limit: 20, per: "1 minute" }
})

export const calculate = Report.handle((rows) => Effect.succeed(Number.sumAll(rows)), {
  policy: reports,
  retry: Retry.fixed({ attempts: 3, delay: "5 seconds" })
})
// #endregion handler

// #region standalone
export const Client = Jobs.client(Report, { mode: "standalone" })
// #endregion standalone

// #region submit
export const request = (key: string) => Report.submit([2, 3], { key })
// #endregion submit

// #region trigger
export const Refresh = Job.make("Refresh")
export const refresh = Trigger.make("stock.west", {
  job: Refresh,
  every: "15 minutes",
  missed: "latest",
  overlap: "skip"
})
export const periodic = Jobs.worker(
  Refresh.handle(() => Effect.log("Refresh requested")),
  refresh
)
// #endregion trigger

// #region family
export const Stock = Job.make("Stock", { success: Schema.Array(Schema.Int) })

const stock = Stock.handle(() =>
  Effect.succeed(Job.children(Report, { inputs: [[2, 3], [7]], concurrency: 2 }))
)

export const ReportWorker = Jobs.worker(stock, calculate)
export const total = Effect.gen(function* () {
  const parent = yield* Stock.submit()
  const counts = yield* parent.await

  return Number.sumAll(counts)
})
// #endregion family

// #region workflow
export const countStep = WorkflowJob.execute("count-west", Report, [2, 3])
export const sendPage = WorkflowJob.dispatch({ limit: 20 })
// #endregion workflow
