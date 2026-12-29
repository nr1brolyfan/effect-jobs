import { parseArgs } from "node:util"
import { Schema } from "effect"

const bounded = (value: string, maximum: number) =>
  Schema.decodeSync(Schema.NumberFromString.check(Schema.isInt(), Schema.isBetween({ minimum: 1, maximum })))(
    value
  )

export const plan = (args: Array<string>) => {
  const { values } = parseArgs({
    args,
    options: {
      run: { type: "boolean", default: false },
      smoke: { type: "boolean", default: false },
      duration: { type: "string" },
      rate: { type: "string" },
      workers: { type: "string" }
    }
  })

  const duration = bounded(values.duration ?? (values.smoke ? "5" : "1800"), 3600)
  const rate = bounded(values.rate ?? (values.smoke ? "20" : "100"), 500)
  const workers = bounded(values.workers ?? "3", 8)
  const total = duration * rate

  if (total > 1_000_000) {
    throw new RangeError("At most one million submissions per soak")
  }

  return { run: values.run, duration, rate, workers, total }
}
