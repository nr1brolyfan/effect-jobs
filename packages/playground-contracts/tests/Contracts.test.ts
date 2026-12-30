import { assert, it } from "@effect/vitest"
import { Jobs } from "effect-jobs"
import * as TestJobs from "effect-jobs/testing"
import * as Array from "effect/Array"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import { Command, matches, Snapshot } from "../src/Dashboard.js"
import { catalog, Charge } from "../src/Jobs.js"

it.effect("keeps the audit actor server-owned and binds evidence to the exact decision", () =>
  Effect.gen(function* () {
    const admin = yield* Jobs.Admin
    const run = yield* Charge.submit({ order: "sample" })

    const request: Command = {
      sandbox: "00000000-0000-4000-8000-000000000001",
      target: run.id,
      key: "00000000-0000-4000-8000-000000000002",
      revision: 1,
      action: "Pause",
      reason: "Investigate"
    }

    const actor = `operator:${request.sandbox}`

    assert.strictEqual(
      Schema.decodeUnknownOption(Command)({ ...request, actor }, { onExcessProperty: "error" })._tag,
      "None"
    )

    yield* admin.pauseRun(run.id, {
      key: request.key,
      actor,
      reason: request.reason,
      revision: request.revision
    })

    const receipt = yield* admin.receipt(request.key)
    assert.isDefined(receipt)
    assert.isTrue(matches(request, receipt))
    assert.isFalse(matches({ ...request, sandbox: "00000000-0000-4000-8000-000000000003" }, receipt))
    assert.isFalse(matches({ ...request, revision: 2 }, receipt))
    assert.isFalse(matches({ ...request, action: "Retry" }, receipt))

    const snapshot = yield* Schema.decodeEffect(Snapshot)({
      sandbox: request.sandbox,
      runs: yield* Stream.runCollect(admin.runs()),
      detail: {
        id: run.id,
        events: yield* Stream.runCollect(admin.events(run.id)),
        history: yield* Stream.runCollect(admin.history(run.id))
      }
    })

    assert.deepEqual(
      Array.map(snapshot.detail?.events ?? [], (event) => event.state),
      ["Queued", "Paused"]
    )

    assert.notInclude(yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(snapshot), "sample")
  }).pipe(
    Effect.provide(Layer.merge(Jobs.client(catalog), Jobs.Admin.layer).pipe(Layer.provide(TestJobs.layer)))
  )
)
