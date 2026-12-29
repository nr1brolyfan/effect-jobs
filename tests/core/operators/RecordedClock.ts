import { Clock, Effect } from "effect"
import { TestClock } from "effect/testing"

/** Record wall-time samples alongside codec and transaction events. */
export const withRecordedClock =
  (events: string[]) =>
  <A, E, R>(operation: Effect.Effect<A, E, R>) => {
    const observed = operation.pipe(
      Effect.updateService(Clock.Clock, (clock) => ({
        currentTimeMillisUnsafe: () => clock.currentTimeMillisUnsafe(),
        currentTimeNanos: clock.currentTimeNanos,
        currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe(),
        monotonicTimeNanos: clock.monotonicTimeNanos,
        monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
        sleep: (duration) => clock.sleep(duration),
        currentTimeMillis: clock.currentTimeMillis.pipe(
          Effect.map((now) => {
            events.push("clock")

            return now
          })
        )
      }))
    )

    return TestClock.setTime(200).pipe(Effect.andThen(observed), Effect.provide(TestClock.layer()))
  }
