import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import { Job, Jobs, Retry, Trigger } from "../../src/index.ts"
import type { Run } from "../../src/index.ts"
import * as WorkflowJob from "../../src/WorkflowJob.ts"

class Mailer extends Context.Service<Mailer, { readonly send: (id: string) => Effect.Effect<number> }>()(
  "test/Mailer"
) {}

const Send = Job.make("Send", {
  version: 2,
  input: Schema.Struct({ id: Schema.String }),
  success: Schema.Int,
  error: Schema.Literals(["Rejected", "Expired"])
})

const Cleanup = Job.make("Cleanup")
const Both = Jobs.make("Both").pipe(Jobs.add(Send), Jobs.add(Cleanup))
const App = Jobs.make("App").pipe(Jobs.add(Both))

const send = Send.handle(
  Effect.fn(function* (input) {
    const mailer = yield* Mailer
    const current = yield* Job.Current
    yield* current.checkCancellation

    return yield* mailer.send(input.id)
  }),
  { retry: Retry.fixed({ attempts: 2, delay: "3 seconds" }).pipe(Retry.while((e) => e === "Rejected")) }
)

const cleanup = Cleanup.handle(() => Effect.void)
const installed = Both.handlers(send, cleanup)
const registered = App.handlers(installed)

const worker = Jobs.worker(registered, Trigger.make("hourly", { job: Cleanup, every: "1 hour" }), {
  capacity: 2
})

const requiresMailer: Mailer extends Layer.Services<typeof worker> ? true : false = true
const requiresCurrent: Job.Current extends Layer.Services<typeof worker> ? true : false = false

const producer: Effect.Effect<
  Run.Run<number, "Rejected" | "Expired">,
  Jobs.SubmitError,
  Jobs.Client
> = Send.submit({
  id: "1"
})

const minimal: Effect.Effect<Run.Run<void, never>, Jobs.SubmitError, Jobs.Client> = Cleanup.submit()

const step = WorkflowJob.execute("send", Send, { id: "1" })
const stepResult: Effect.Success<typeof step> = 1
const stepError: Effect.Error<typeof step> = "Rejected"
const stepNeedsMailer: Mailer extends Effect.Services<typeof step> ? true : false = false

const check = () => {
  const noInput = WorkflowJob.execute("cleanup", Cleanup)
  // @ts-expect-error a workflow cannot omit a required job input
  const missingInput = WorkflowJob.execute("send", Send)
  // @ts-expect-error the workflow derives the key, preventing cross-execution collisions
  const customKey = WorkflowJob.execute("send", Send, { id: "1" }, { key: "custom" })
  // @ts-expect-error the scheduling options are mutually exclusive inside a workflow too
  const both = WorkflowJob.execute("send", Send, { id: "1" }, { delay: 1, at: 100 })
  // @ts-expect-error workflow steps return the decoded output, not a handle
  const handle: Effect.Success<typeof step> = Send.run("id")
  const unexpected = () => Effect.fail("Unknown" as const)
  // @ts-expect-error input is required
  const empty = Send.submit()
  // @ts-expect-error payload must match the input Schema
  const malformed = Send.submit({ id: 1 })
  // @ts-expect-error the submit schedule is exclusive
  const ambiguous = Send.submit({ id: "a" }, { delay: "1 minute", at: 1 })
  // @ts-expect-error successful results match the declared contract
  Send.handle(() => Effect.succeed("wrong"))
  const acceptsUnknown: typeof unexpected extends Parameters<typeof Send.handle>[0] ? true : false = false
  // @ts-expect-error duplicate contract
  Both.pipe(Jobs.add(Send))
  // @ts-expect-error missing handler
  Both.handlers(send)
  // @ts-expect-error duplicate handler
  Both.handlers(send, cleanup, cleanup)
  // @ts-expect-error duplicate direct worker bindings
  Jobs.worker(send, send)
  // @ts-expect-error duplicate job across installation and handler
  Jobs.worker(registered, cleanup)
  // @ts-expect-error a trigger alone cannot execute its occurrences
  Jobs.worker(Trigger.make("hourly", { job: Cleanup, every: "1 hour" }))
  // @ts-expect-error nested handlers must also cover the complete group
  App.handlers(cleanup)
  // @ts-expect-error trigger requires an input
  Trigger.make("send", { job: Send, every: "1 hour" })
  // @ts-expect-error cron and interval cannot both be supplied
  Trigger.make("hourly", { job: Cleanup, cron: "0 * * * *", every: "1 hour" })
  // @ts-expect-error invalid child input
  Job.children(Send, { inputs: [{ id: 42 }] })
  // @ts-expect-error aggregation result is an array
  Send.handle(() => Effect.succeed(Job.children(Send, { inputs: [] })))
  // @ts-expect-error a handler's dependencies cannot disappear in group composition
  const missing: Jobs.Installation<Job.Contract, never> = registered

  return {
    missing,
    empty,
    malformed,
    ambiguous,
    acceptsUnknown,
    noInput,
    missingInput,
    customKey,
    both,
    handle
  }
}

export {
  check,
  producer,
  minimal,
  registered,
  requiresMailer,
  requiresCurrent,
  stepResult,
  stepError,
  stepNeedsMailer
}
