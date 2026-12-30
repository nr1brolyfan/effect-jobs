import { assert } from "chai"
import { Job, Jobs, Payload, Policy, Retry, type Run, Trigger } from "effect-jobs"
import * as Cli from "effect-jobs/cli"
import * as TestJobs from "effect-jobs/testing"
import * as WorkflowJob from "effect-jobs/workflow"
import * as Array from "effect/Array"
import * as Boolean from "effect/Boolean"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"

const envelope = Payload.protected(Schema.Struct({ fingerprint: Schema.String, value: Schema.String }))

const Charge = Job.make("Charge", {
  input: Schema.Struct({ amount: Schema.Number, card: envelope }),
  success: Schema.NumberFromString,
  error: Schema.Literal("Declined")
})

const Billing = Jobs.make("Billing").pipe(Jobs.add(Charge))

const handlers = Billing.handlers(
  Charge.handle(
    (payment) =>
      Boolean.match(payment.amount > 0, {
        onTrue: () => Effect.succeed(payment.amount),
        onFalse: () => Effect.fail("Declined" as const)
      }),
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

const produce: Effect.Effect<Run.Submitted<typeof Charge>, Jobs.SubmitError, Jobs.Client> = Charge.submit(
  input,
  {
    key: "purchase"
  }
)

assert.strictEqual(typeof Cli.make, "function")
assert.strictEqual(typeof WorkflowJob.execute, "function")
assert.strictEqual(typeof Trigger.make, "function")

// oxlint-disable-next-line effect-jobs/no-run-effect -- Entry point of the Node and Bun consumer.
const check = Effect.runPromise(
  Effect.gen(function* () {
    const run = yield* produce.pipe(Jobs.transaction({ verify: (job) => job.exists }))
    assert.strictEqual(run.submission, "Inserted")
    assert.strictEqual(yield* run.exists, true)

    const same = yield* Charge.submit(
      { ...input, card: { ...input.card, value: "second" } },
      { key: "purchase" }
    )

    assert.strictEqual(same.id, run.id)
    assert.strictEqual(same.submission, "Existing")
    const conflict = yield* Effect.flip(Charge.submit({ ...input, amount: 2 }, { key: "purchase" }))
    assert.strictEqual(conflict._tag, "Conflict")
    assert.strictEqual(Jobs.isTransientError(conflict), false)

    const rollback = yield* Effect.flip(
      Jobs.transaction(Effect.andThen(Charge.submit(input), Effect.fail("rollback")))
    )

    assert.strictEqual(rollback, "rollback")
    const denied = yield* Charge.submit({ ...input, amount: -1 })
    assert.strictEqual((yield* Jobs.drain()).started, 2)
    assert.strictEqual((yield* Jobs.drain()).started, 0)
    const result: number = yield* Charge.run(run.id).await
    assert.strictEqual(result, input.amount)
    assert.strictEqual(yield* Effect.flip(denied.await), "Declined")
    const events = yield* Stream.runCollect(run.events)

    assert.deepEqual(
      Array.map(events, (event) => event.state),
      ["Queued", "Running", "Succeeded"]
    )
  }).pipe(Effect.provide(layer))
)

// oxlint-disable-next-line effect-jobs/no-await -- Wait for the standalone check before exiting.
await check
