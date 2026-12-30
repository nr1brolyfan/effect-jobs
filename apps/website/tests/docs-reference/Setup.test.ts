import { assert, expect, it } from "@effect/vitest"
import { Jobs } from "effect-jobs"
import * as TestJobs from "effect-jobs/testing"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { Confirm } from "../../examples/docs/orders/Contracts.ts"
import { confirmation } from "../../examples/docs/orders/First.ts"
import { cancelReport } from "../../examples/docs/ReportOperators.ts"
import { Client, request } from "../../examples/docs/ReportWorkflow.ts"

it.effect("replays report cancellation with the operator's original revision", () =>
  Effect.gen(function* () {
    const admin = yield* Jobs.Admin
    const { id } = yield* request("west")
    const { revision } = yield* admin.inspect(id)
    const change = { key: "cancel-west", actor: "operator", reason: "withdrawn", revision }
    const cancelled = yield* cancelReport(id, change)
    assert.strictEqual(cancelled._tag, "Cancelled")
    assert.ok(cancelled.revision > revision)
    expect(yield* cancelReport(id, change)).toStrictEqual(cancelled)
    assert.strictEqual((yield* admin.receipt(change.key))?.request.revision, revision)

    const changed = yield* Effect.flip(cancelReport(id, { ...change, revision: cancelled.revision }))
    assert.strictEqual(changed._tag, "Conflict")
  }).pipe(Effect.provide(Layer.merge(Client, Jobs.Admin.layer).pipe(Layer.provide(TestJobs.layer))))
)

it.live("each installation owns its keys and worker", () =>
  Effect.gen(function* () {
    const run = (orderId: string) =>
      Effect.gen(function* () {
        const handle = yield* Confirm.submit({ orderId }, { key: "same" })
        yield* Jobs.drain({ limit: 1 })

        return yield* handle.await
      }).pipe(
        Effect.provide(
          Layer.merge(Jobs.client(Confirm), Jobs.worker(confirmation)).pipe(Layer.provide(TestJobs.layer))
        )
      )

    const receipts = yield* Effect.all([run("a"), run("b")], { concurrency: 2 }).pipe(
      Effect.timeout("5 seconds")
    )

    expect(receipts).toStrictEqual(["Receipt for a", "Receipt for b"])
  })
)

export function negativeTypes() {
  // @ts-expect-error Order IDs are strings.
  const invalid = Confirm.submit({ orderId: 1 })
  // @ts-expect-error The contract requires a string result.
  Confirm.handle(() => Effect.succeed(1))

  return invalid
}
