import { Effect, Layer } from "effect"
import { Jobs } from "effect-jobs"
import * as TestJobs from "effect-jobs/testing"
import { expect, test } from "vitest"
import { Confirm } from "../../examples/docs/orders/Contracts.js"
import { confirmation } from "../../examples/docs/orders/First.js"

test("each installation owns its keys and worker", async () => {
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

  expect(
    await Effect.runPromise(
      Effect.all([run("a"), run("b")], { concurrency: 2 }).pipe(Effect.timeout("5 seconds"))
    )
  ).toEqual(["Receipt for a", "Receipt for b"])
})

export function negativeTypes() {
  // @ts-expect-error Order IDs are strings.
  const invalid = Confirm.submit({ orderId: 1 })
  // @ts-expect-error The contract requires a string result.
  Confirm.handle(() => Effect.succeed(1))

  return invalid
}
