import { Context, Effect, Layer, Schema } from "effect"
import { Job, Jobs, Retry } from "../../src/index.js"

class Seal extends Context.Service<Seal, {}>()("test/Seal") {}
class Open extends Context.Service<Open, {}>()("test/Open") {}
class Write extends Context.Service<Write, {}>()("test/Write") {}
class Read extends Context.Service<Read, {}>()("test/Read") {}

declare const input: Schema.Codec<bigint, string, Open, Seal>
declare const success: Schema.Codec<number, string, Read, Write>
const task = Job.make("Request", { input, success, error: Schema.Literal("Denied") })
const other = Job.make("Request", { version: 2, input: Schema.String })
const catalog = Jobs.make("Requests").pipe(Jobs.add(task), Jobs.add(other))
const handler = task.handle((value) => Effect.succeed(Number(value)))

const worker = Jobs.worker(
  catalog.handlers(
    handler,
    other.handle(() => Effect.void)
  )
)

const submitted = task.submit(1n)
const handle = task.run("id")
type Exact<A, B> = [A, B] extends [B, A] ? true : false
type True<A extends true> = A
export type WorkerServices = True<Exact<Layer.Services<typeof worker>, Jobs.Store | Open | Write>>
export type ProducerServices = True<Exact<Effect.Services<typeof submitted>, Jobs.Client | Seal>>
export type ReaderServices = True<Exact<Effect.Services<typeof handle.await>, Jobs.Client | Read>>
export type StatusServices = True<Exact<Effect.Services<typeof handle.status>, Jobs.Client>>
// @ts-expect-error the result decoder is required even for a restored handle
export type MissingReader = True<Exact<Effect.Services<typeof handle.await>, Jobs.Client>>
// @ts-expect-error the worker owns settlement
export type ManualSettlement = Effect.Success<typeof Job.Current>["complete"]

export const invalid = () => {
  // @ts-expect-error a wire value cannot replace the decoded input
  const wire = task.submit("1")
  // @ts-expect-error version 2 cannot receive the version 1 input
  const wrongVersion = other.submit(1n)
  // @ts-expect-error nested groups cannot repeat an existing name and version
  catalog.pipe(Jobs.add(Jobs.make("Duplicate").pipe(Jobs.add(task))))

  task.handle(() => Effect.succeed(1), {
    // @ts-expect-error a retry decision must accept the declared domain error
    retry: Retry.make((context: Retry.Context<number>) => Retry.after(context.error))
  })

  // @ts-expect-error the policy key receives decoded input
  task.handle(() => Effect.succeed(1), { concurrency: { limit: 1, key: (value: string) => value } })
  // @ts-expect-error a reschedule needs a single time
  const ambiguous = handle.reschedule({ at: 0, delay: 0 })

  Job.make("Parent", { success: Schema.Array(Schema.Number) }).handle(() =>
    // @ts-expect-error collecting children must preserve the tagged failures
    Effect.succeed(Job.children(task, { inputs: [1n], failure: "collect" }))
  )

  return { wire, wrongVersion, ambiguous }
}
