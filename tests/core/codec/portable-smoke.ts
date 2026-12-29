// Exercise the installed package through its portable entry points.
// Run after build: node tests/core/codec/portable-smoke.ts
//                  bun tests/core/codec/portable-smoke.ts
import assert from "node:assert/strict"
import { Effect, Layer, Schema } from "effect"
import { Job, Jobs, Payload } from "effect-jobs"
import * as TestJobs from "effect-jobs/testing"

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

await Effect.runPromise(
  Effect.gen(function* () {
    const first = yield* job.submit(input, { key: "invoice" })

    const second = yield* job.submit(
      { ...input, value: { ...input.value, ciphertext: "two" } },
      { key: "invoice" }
    )

    assert.equal(first.id, second.id)
    const store = yield* Jobs.Store
    const tickets = yield* store.pendingRoutes([job], 2)
    assert.equal(tickets.length, 1)

    assert.equal(
      tickets[0]?.input.projection,
      '{"data":{"amount":"1.5","kind":"secret","value":null},"protected":{"/value":"stable"}}'
    )

    assert.equal((yield* Jobs.drain()).started, 1)
    yield* first.await
  }).pipe(Effect.provide(live))
)

console.log(`PASS built codec smoke: Node ${process.version}, Bun ${process.versions["bun"] ?? "absent"}`)
