import assert from "node:assert/strict"
import { createRequire } from "node:module"
import { sandbox } from "@effect-jobs/playground-contracts/Fixtures"
import { Effect } from "effect"
import * as Codec from "effect-jobs/JobPayloadCodec"
import { FakeProvider } from "../../src/providers/FakeProvider.js"
import * as Provider from "../../src/providers/FakeProviderLayer.js"
import * as Definitions from "../../src/scenarios/Definitions.js"
import * as Plan from "../../src/scenarios/Plan.js"
import * as PrivateDocument from "../../src/scenarios/PrivateDocument.js"

const require = createRequire(import.meta.url)
assert.throws(() => require.resolve("drizzle-orm"), { code: "MODULE_NOT_FOUND" })
assert.throws(() => require.resolve("pg"), { code: "MODULE_NOT_FOUND" })

await Effect.runPromise(
  Effect.gen(function* () {
    const definitions = yield* Definitions.Definitions

    const plans = yield* Plan.plan(
      { sandbox: sandbox.ref, requestId: "packed-smoke", scenario: "unknown-outcome", count: 6 },
      sandbox.ref,
      0
    )

    const job = plans[3]
    assert(job)
    const payload = Plan.exportPayload(job.payload)
    const one = yield* Codec.encodeJobPayload(definitions.ExportPayload, payload)
    const two = yield* Codec.encodeJobPayload(definitions.ExportPayload, payload)
    assert.notDeepEqual(one.payloadBytes, two.payloadBytes)
    assert.deepEqual(one.semanticProjectionBytes, two.semanticProjectionBytes)
    assert.deepEqual(yield* Codec.decodeJobPayload(definitions.ExportPayload, one), payload)
    const provider = yield* FakeProvider

    const command = {
      sandbox: payload.sandbox,
      producer: job.producer,
      workload: job.workload,
      behavior: payload.behavior,
      semanticProjection: one.semanticProjectionBytes
    }

    assert.equal((yield* Effect.flip(provider.execute(command)))._tag, "ResponseLost")
    assert.equal((yield* provider.inspect(command))?.effects, 1)
    yield* provider.execute({ ...command, semanticProjection: two.semanticProjectionBytes })
    assert.equal((yield* provider.inspect(command))?.effects, 1)
  }).pipe(
    Effect.provide(PrivateDocument.keysLayer),
    Effect.provide(Provider.layer),
    Effect.provide(Definitions.layer)
  )
)

console.log("packed scenarios: encrypted typed payload and idempotent response-loss reconciliation PASS")
