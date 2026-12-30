import { expect, it } from "@effect/vitest"
import {
  Callbacks,
  resolveCallbackSchedule,
  type Callback,
  type CallbackFactory,
  type CallbackStatus
} from "alchemy/Callback"
import { RuntimeContext } from "alchemy/RuntimeContext"
import { Clock, Effect, Layer, Schema, type Scope } from "effect"
import { TestClock } from "effect/testing"
import { coordinator } from "../../src/Alchemy.js"
import { Job, Jobs } from "../../src/index.js"
import * as TestJobs from "../../src/TestJobs.js"

const Work = Job.make("Work", { input: Schema.String, success: Schema.String })

// Keep the callback payload and registration services together, as Alchemy does.
const scheduler = () => {
  const pending = new Map<string, CallbackStatus & { run: Effect.Effect<unknown> }>()

  const make: CallbackFactory = <Payload, R>(
    name: string,
    handler: (payload: Payload) => Effect.Effect<unknown, never, R>
  ) =>
    Effect.gen(function* (): Effect.fn.Return<Callback<Payload>, never, Exclude<R, Scope.Scope>> {
      const context = yield* Effect.context<Exclude<R, Scope.Scope>>()

      return {
        schedule: (id, options) =>
          Effect.gen(function* () {
            const { at } = yield* resolveCallbackSchedule(name, options, yield* Clock.currentTimeMillis)

            pending.set(id, {
              scheduledAt: at,
              progress: options.progress,
              run: Effect.scoped(handler(options.payload)).pipe(Effect.provide(context))
            })
          }),
        getStatus: (id) => Effect.sync(() => pending.get(id)),
        cancel: (id) => Effect.sync(() => void pending.delete(id))
      }
    })

  const fire = Effect.gen(function* () {
    const alarm = pending.get("drain")

    if (!alarm) {
      return yield* Effect.die("Missing drain alarm")
    }

    yield* TestClock.setTime(alarm.scheduledAt)
    yield* alarm.run

    if (pending.get("drain") === alarm) {
      pending.delete("drain")
    }
  })

  return { make, fire, next: () => pending.get("drain")?.scheduledAt }
}

it.effect("uses the relative storage wait for a future run and cooldown only for work already due", () =>
  Effect.gen(function* () {
    const alarms = scheduler()
    const worker = yield* Jobs.Worker

    // The remote clock reports times a minute ahead of the coordinator.
    const remote = Layer.succeed(Jobs.Worker, {
      ...worker,
      drain: (options) =>
        Effect.map(worker.drain(options), (report) => ({
          ...report,
          observedAt: report.observedAt + 60_000,
          nextWakeUp: report.nextWakeUp === null ? null : report.nextWakeUp + 60_000
        }))
    })

    const host = yield* coordinator("remote", remote, { limit: 1 }).pipe(
      Effect.provideService(Callbacks, alarms)
    )

    yield* host.arm
    const job = yield* Work.submit("short", { delay: 200, deadline: 600 })
    yield* host.wake
    yield* alarms.fire
    expect(alarms.next()).toBe(200)
    yield* alarms.fire
    expect((yield* job.status)._tag).toBe("Succeeded")
    expect(alarms.next()).toBeUndefined()

    yield* Work.submit("first")
    yield* Work.submit("second")
    yield* host.wake
    yield* alarms.fire
    expect(alarms.next()).toBe(1_200)
  }).pipe(
    Effect.provide(
      Layer.merge(Jobs.client(Work), Jobs.worker(Work.handle(Effect.succeed))).pipe(
        Layer.provide(TestJobs.layer),
        Layer.merge(RuntimeContext.phantom)
      )
    )
  )
)
