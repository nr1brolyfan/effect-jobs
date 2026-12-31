import { parseArgs } from "node:util"
import * as Boolean from "effect/Boolean"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"

const invalid = (error: Error): never => {
  // oxlint-disable-next-line effect-jobs/no-throw -- Synchronous CLI argument parsing propagates validation errors to callers.
  throw error
}

const bounded = (value: string, maximum: number) =>
  Schema.decodeResult(
    Schema.NumberFromString.check(Schema.isInt(), Schema.isBetween({ minimum: 1, maximum }))
  )(value).pipe(Result.match({ onSuccess: (n) => n, onFailure: invalid }))

export const plan = (args: Array<string>) => {
  const { values } = parseArgs({
    args,
    options: {
      run: { type: "boolean", default: false },
      smoke: { type: "boolean", default: false },
      duration: { type: "string" },
      rate: { type: "string" },
      workers: { type: "string" },
      capacity: { type: "string" }
    }
  })

  const duration = bounded(
    values.duration ?? Boolean.match(values.smoke, { onTrue: () => "5", onFalse: () => "1800" }),
    3600
  )

  const rate = bounded(
    values.rate ?? Boolean.match(values.smoke, { onTrue: () => "20", onFalse: () => "100" }),
    500
  )

  const workers = bounded(values.workers ?? "3", 8)
  const capacity = bounded(values.capacity ?? "4", 32)
  const total = duration * rate

  return Boolean.match(total > 1_000_000, {
    onTrue: () => invalid(new RangeError("At most one million submissions per soak")),
    onFalse: () => ({ run: values.run, duration, rate, workers, capacity, total })
  })
}
