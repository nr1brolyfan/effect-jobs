import { Clock, Effect } from "effect"
import { WakeAlarm } from "../src/cloudflare/WakeCycle.js"
import * as DemoCycle from "../src/demo/Cycle.js"
import * as Demo from "../src/demo/Manager.js"
import * as Event from "../src/execution/Event.js"
import * as Executor from "../src/execution/Executor.js"
import type * as Definitions from "../src/scenarios/Definitions.js"

// Each lane serializes its own bounded passes. PostgreSQL owns all durable
// work, including recovery after a process restart or a missed wake.
export const start = (config: Event.Config, definitions: Definitions.Setup) =>
  Effect.gen(function* () {
    const supervise = <E>(lane: string, pass: Effect.Effect<number, E>) =>
      pass.pipe(
        Effect.catchCause(() => Effect.as(Effect.logWarning({ event: "demo.pass.failed", lane }), 5000)),
        Effect.flatMap((delay) => Effect.sleep(delay)),
        Effect.forever,
        Effect.forkScoped
      )

    yield* supervise(
      "generator",
      Event.run(config, Effect.void, DemoCycle.run(config.schema), definitions).pipe(
        Effect.timeout("15 seconds"),
        Effect.map((result) => (result.phase === "preparing" ? 1000 : Demo.limits.tickMillis))
      )
    )

    for (const queue of Executor.queueNames) {
      yield* supervise(
        queue,
        Effect.gen(function* () {
          let next = 0

          const alarm = WakeAlarm.of({
            set: (at) =>
              Effect.sync(() => {
                next = at
              }),
            clear: Effect.sync(() => {
              next = 0
            })
          })

          yield* Event.run(
            config,
            Effect.void,
            Executor.run(config.schema, queue).pipe(
              Effect.provideService(WakeAlarm, alarm),
              Effect.provideService(Executor.ExecutionHints, { reconcile: Effect.void })
            ),
            definitions
          )

          return next === 0 ? 1000 : Math.max(100, Math.min(5000, next - (yield* Clock.currentTimeMillis)))
        })
      )
    }
  })
