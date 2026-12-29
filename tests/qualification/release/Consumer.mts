import assert from "node:assert/strict"
import { Effect, Layer, Schema, Stream } from "effect"
import { Job, Jobs, Payload, Policy, Retry, type Run, Trigger } from "effect-jobs"
import * as Cli from "effect-jobs/cli"
import * as TestJobs from "effect-jobs/testing"
import * as WorkflowJob from "effect-jobs/workflow"

const envelope = Payload.protected(Schema.Struct({ fingerprint: Schema.String, value: Schema.String }))

const Charge = Job.make("Charge", {
  input: Schema.Struct({ amount: Schema.Number, card: envelope }),
  success: Schema.NumberFromString,
  error: Schema.Literal("Declined")
})

const Billing = Jobs.make("Billing").pipe(Jobs.add(Charge))

const handlers = Billing.handlers(
  Charge.handle(
    (payment) => (payment.amount > 0 ? Effect.succeed(payment.amount) : Effect.fail("Declined" as const)),
    {
      retry: Retry.none,
      policy: Policy.make("payments", { concurrency: 1 })
    }
  )
)

const layer = Layer.merge(Jobs.client(Billing), Jobs.worker(handlers)).pipe(
  Layer.provideMerge(TestJobs.layer)
)

const input = { amount: 1.25, card: { fingerprint: "token", value: "first" } }

const produce: Effect.Effect<Run.Of<typeof Charge>, Jobs.SubmitError, Jobs.Client> = Charge.submit(input, {
  key: "purchase"
})

assert.equal(typeof Cli.make, "function")
assert.equal(typeof WorkflowJob.execute, "function")
assert.equal(typeof Trigger.make, "function")

await Effect.runPromise(
  Effect.gen(function* () {
    const run = yield* Jobs.transaction(produce)

    const same = yield* Charge.submit(
      { ...input, card: { ...input.card, value: "second" } },
      { key: "purchase" }
    )

    assert.equal(same.id, run.id)
    const conflict = yield* Effect.flip(Charge.submit({ ...input, amount: 2 }, { key: "purchase" }))
    assert.equal(conflict._tag, "Conflict")

    const rollback = yield* Effect.flip(
      Jobs.transaction(Effect.andThen(Charge.submit(input), Effect.fail("rollback")))
    )

    assert.equal(rollback, "rollback")
    const denied = yield* Charge.submit({ ...input, amount: -1 })
    assert.equal((yield* Jobs.drain()).started, 2)
    assert.equal((yield* Jobs.drain()).started, 0)
    const result: number = yield* Charge.run(run.id).await
    assert.equal(result, input.amount)
    assert.equal(yield* Effect.flip(denied.await), "Declined")
    const events = yield* Stream.runCollect(run.events)

    assert.deepEqual(
      events.map((event) => event.state),
      ["Queued", "Running", "Succeeded"]
    )
  }).pipe(Effect.provide(layer))
)
