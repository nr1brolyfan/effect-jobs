import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import { Job, Jobs, Retry } from "../../src/index.js"
import * as TestJobs from "../../src/TestJobs.js"

export const GenerateInvoice = Job.make("GenerateInvoice", {
  input: Schema.Struct({ invoiceId: Schema.String }),
  success: Schema.String
})

const handler = GenerateInvoice.handle(
  Effect.fnUntraced(function* (input) {
    const current = yield* Job.Current

    yield* Effect.when(
      Effect.fail(new Job.Transient({ retryAfter: 500 })),
      Effect.succeed(current.attempt === 1)
    )

    return input.invoiceId
  }),
  { retry: Retry.fixed({ attempts: 2, delay: 500 }) }
)

// Share one store across submission and execution. Supply the host tracer,
// logger and metric registry at invocation. Keep private data off annotations.
const services = Layer.merge(Jobs.client(GenerateInvoice), Jobs.worker(handler)).pipe(
  Layer.provide(TestJobs.layer)
)

export const example = Effect.gen(function* () {
  const run = yield* GenerateInvoice.submit({ invoiceId: "example" })
  yield* Jobs.drain()

  // The first settlement succeeded and scheduled a retry. A later drain
  // can claim it when eligible. Read durable state separately from span status.
  return yield* run.status
}).pipe(Effect.provide(services))
