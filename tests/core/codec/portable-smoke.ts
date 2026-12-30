import { Job, Jobs, Payload } from "effect-jobs"
import * as TestJobs from "effect-jobs/testing"
import * as Console from "effect/Console"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
// Exercise the installed package through its portable entry points.
// Run after build: node tests/core/codec/portable-smoke.ts
//                  bun tests/core/codec/portable-smoke.ts
import { assert } from "vitest"

const Protected = Payload.protected(Schema.Struct({ ciphertext: Schema.String, fingerprint: Schema.String }))

const Input = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("public"), value: Schema.String }),
  Schema.Struct({
    kind: Schema.Literal("secret"),
    value: Protected,
    amount: Schema.NumberFromString
  })
])

const input: typeof Input.Type = {
  kind: "secret",
  value: { ciphertext: "one", fingerprint: "stable" },
  amount: 1.5
}

const job = Job.make("Protected", { input: Input })
const handler = job.handle((value) => Effect.sync(() => assert.deepEqual(value, input)))
const live = Layer.merge(Jobs.client(job), Jobs.worker(handler)).pipe(Layer.provideMerge(TestJobs.layer))

// oxlint-disable-next-line effect-jobs/no-run-effect -- Entry point of the Node and Bun consumer.
const check = Effect.runPromise(
  Effect.gen(function* () {
    const first = yield* job.submit(input, { key: "invoice" })

    const second = yield* job.submit(
      { ...input, value: { ...input.value, ciphertext: "two" } },
      { key: "invoice" }
    )

    assert.strictEqual(first.id, second.id)
    const store = yield* Jobs.Store
    const tickets = yield* store.pendingRoutes([job], 2)
    assert.strictEqual(tickets.length, 1)

    assert.strictEqual(
      tickets[0]?.input.projection,
      '{"data":{"amount":"1.5","kind":"secret","value":null},"protected":{"/value":"stable"}}'
    )

    assert.strictEqual((yield* Jobs.drain()).started, 1)
    yield* first.await
    yield* Console.log(`PASS built codec smoke: ${process.execPath} ${process.version}`)
  }).pipe(Effect.provide(live))
)

// oxlint-disable-next-line effect-jobs/no-await -- Wait for the standalone check before exiting.
await check
