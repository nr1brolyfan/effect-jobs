import { Clock, Effect } from "effect"

/** Control wall-clock milliseconds without changing workerd timers. */
export const withMillis = (read: () => number) =>
  Effect.updateService(Clock.Clock, (clock) => ({
    currentTimeMillisUnsafe: read,
    currentTimeMillis: Effect.sync(read),
    currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe(),
    currentTimeNanos: clock.currentTimeNanos,
    monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
    monotonicTimeNanos: clock.monotonicTimeNanos,
    sleep: (duration) => clock.sleep(duration)
  }))
