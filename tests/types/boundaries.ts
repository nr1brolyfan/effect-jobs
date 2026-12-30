import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import { Job, Jobs, Retry } from "../../src/index.ts"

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

const plain = submitted.pipe(Jobs.transaction)
declare const inspect: (id: string) => Effect.Effect<boolean, "Unavailable", Read>
const verified = submitted.pipe(Jobs.transaction({ verify: (run) => inspect(run.id) }))
export type PlainTransaction = True<Exact<typeof plain, typeof submitted>>
export type VerifiedResult = True<Exact<Effect.Success<typeof verified>, Effect.Success<typeof submitted>>>
export type VerifiedErrors = True<Exact<Effect.Error<typeof verified>, Jobs.SubmitError | "Unavailable">>
export type VerifiedServices = True<Exact<Effect.Services<typeof verified>, Jobs.Client | Seal | Read>>
export type Submission = True<Exact<Effect.Success<typeof submitted>["submission"], "Inserted" | "Existing">>
// @ts-expect-error a reconstructed run has no submission outcome
export type RestoredSubmission = typeof handle.submission
const receipt = submitted.pipe(Jobs.transaction({ verify: () => Effect.succeed(true) }))
export type WithReceipt = True<Exact<typeof receipt, typeof submitted>>
const verify = (run: typeof handle) => run.status
export const invalidCheck: Jobs.TransactionOptions<
  typeof handle,
  Effect.Error<typeof handle.status>,
  Jobs.Client
> = {
  // @ts-expect-error a status object cannot confirm a commit
  verify
}

const optional: { version?: 2; input?: typeof input; success?: Schema.String; error?: typeof success } = {}
const dynamic = Job.make("Dynamic", optional)
const restored = dynamic.run("id")
export type OptionalVersion = True<Exact<typeof dynamic.version, 1 | 2>>
export type OptionalInput = True<Exact<Job.Input<typeof dynamic>, void | bigint>>
export type OptionalSuccess = True<Exact<Effect.Success<typeof restored.await>, void | string>>
export type OptionalError = True<Exact<typeof dynamic.error, Schema.Never | typeof success>>
export type OptionalReader = True<Exact<Effect.Services<typeof restored.await>, Jobs.Client | Read>>
export type OptionalProducer = True<
  Exact<Effect.Services<ReturnType<typeof dynamic.submit>>, Jobs.Client | Seal>
>
export type OptionalWorker = True<Exact<Job.Requirements<typeof dynamic>, Open | Write>>

declare const maybe: { version: 3; success: Schema.String } | undefined
const conditional = Job.make("Conditional", maybe)
export type ConditionalVersion = True<Exact<typeof conditional.version, 1 | 3>>
export type ConditionalSuccess = True<Exact<Job.Success<typeof conditional>, void | string>>
export type ExplicitVersion = True<Exact<typeof other.version, 2>>
export type ExplicitSuccess = True<Exact<Job.Success<typeof task>, number>>
export type DefaultVersion = True<Exact<typeof task.version, 1>>
export type DefaultSuccess = True<Exact<Job.Success<typeof other>, void>>
export type RunRetry = True<
  Exact<Parameters<typeof handle.retry>[0], { readonly children: "failed" } | undefined>
>
export type AdminRetry = True<Exact<Jobs.RetryOptions["children"], "failed" | undefined>>

export type WorkerServices = True<Exact<Layer.Services<typeof worker>, Jobs.Store | Open | Write>>
export type ProducerServices = True<Exact<Effect.Services<typeof submitted>, Jobs.Client | Seal>>
export type ReaderServices = True<Exact<Effect.Services<typeof handle.await>, Jobs.Client | Read>>
export type StatusServices = True<Exact<Effect.Services<typeof handle.status>, Jobs.Client>>
// @ts-expect-error the result decoder is required even for a restored handle
export type MissingReader = True<Exact<Effect.Services<typeof handle.await>, Jobs.Client>>
// @ts-expect-error the worker owns settlement
export type ManualSettlement = Effect.Success<typeof Job.Current>["complete"]

export const invalid = () => {
  // @ts-expect-error a misspelt schema option must not silently default to Void
  Job.make("Typo", { version: 2, succes: Schema.String })

  // @ts-expect-error the optional result schema can be absent at runtime
  const guaranteed: Effect.Effect<
    string,
    Effect.Error<typeof restored.await>,
    Jobs.Client | Read
  > = restored.await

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

  return { wire, wrongVersion, ambiguous, guaranteed }
}
