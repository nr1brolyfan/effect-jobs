import "../../postgresql/Source.ts"
import { Array, Console, Effect, Schema } from "effect"
import { plan } from "./Support.ts"

const print = (value: unknown) =>
  Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(value).pipe(
    Effect.flatMap((line) => Console.log(line))
  )

const main = Effect.gen(function* () {
  const options = plan(Array.drop(process.argv, 2))
  yield* print(options)

  yield* Effect.gen(function* () {
    const { workload } = yield* Effect.promise(() => import("./Workload.ts"))
    yield* print(yield* workload(options))
  }).pipe(Effect.when(Effect.succeed(options.run)))
})

// oxlint-disable-next-line effect-jobs/no-run-effect -- Standalone process entry point.
const completion = Effect.runPromise(main)

// oxlint-disable-next-line effect-jobs/no-await -- Wait for scoped finalizers and propagate process failure.
await completion
