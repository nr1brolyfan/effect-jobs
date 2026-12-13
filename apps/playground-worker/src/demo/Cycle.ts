import { Effect, References } from "effect"
import * as Manager from "./Manager.js"
import * as RepairShowcase from "./RepairShowcase.js"

export const run = (schema: string, rotationMillis?: number) =>
  Effect.gen(function* () {
    const result = yield* Manager.tick(schema, rotationMillis)
    let showcase = "showcase" in result ? result.showcase : undefined

    if (result.phase === "published" || result.phase === "running" || result.phase === "waiting") {
      const sandbox = yield* Manager.current(schema)
      showcase = yield* RepairShowcase.run(schema, sandbox)
    }

    // Neither outcome authorizes a replay. A later tick follows the receipt path.
    if (showcase === "rejected" || showcase === "outcome-unknown") {
      yield* Effect.logWarning({ event: "playground.demo.showcase", outcome: showcase }).pipe(
        Effect.provideService(References.CurrentLogAnnotations, {}),
        Effect.provideService(References.CurrentLogSpans, [])
      )
    }

    return result
  })
