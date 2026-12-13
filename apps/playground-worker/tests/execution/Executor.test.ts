import { Clock, Duration, Effect, Layer, Schema } from "effect"
import * as Job from "effect-jobs/Job"
import * as JobApi from "effect-jobs/JobApi"
import * as Group from "effect-jobs/JobGroup"
import * as Producer from "effect-jobs/JobProducer"
import * as Queue from "effect-jobs/JobQueue"
import { JobStorage, JobStorageUnavailable } from "effect-jobs/JobStorage"
import * as Worker from "effect-jobs/JobWorker"
import * as Jobs from "effect-jobs/PostgreSqlJobs"
import { PostgreSqlApplication } from "effect-jobs/PostgreSqlTransaction"
import { memoryLayer } from "effect-jobs/testing"
import { SqlClient } from "effect/sql/SqlClient"
import { TestClock } from "effect/testing"
import { describe, expect, it } from "vitest"
import { WakeAlarm } from "../../src/cloudflare/WakeCycle.js"
import * as Executor from "../../src/execution/Executor.js"
import * as Documents from "../../src/scenarios/PrivateDocument.js"
import { runPromise } from "../scenarios/Setup.js"
import * as SqlFixture from "../SqlFixture.js"

interface Cycle {
  readonly queue: Executor.QueueName
  readonly active: number
  readonly overdue?: "due" | "recovery" | "generate"
  readonly failure?: "recovery" | "claim"
}

// Drive the public worker against the same in-memory storage used for enqueue.
// Only the app's two schedule reads and the repair candidate query use fixture SQL.
const exercise = (cycle: Cycle) =>
  runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(100_000)
      const start = yield* Clock.currentTimeMillis
      const alarms: Array<number | "clear"> = []
      const queries: string[] = []
      let hints = 0
      let calls = 0

      const row = {
        now: "100000",
        active_until: cycle.active === 0 ? null : String(100_000 + cycle.active),
        due: null,
        recovery: null,
        generate: null,
        ...(cycle.overdue ? { [cycle.overdue]: "99000" } : {})
      }

      const sql = yield* SqlFixture.client(
        SqlFixture.connection((text) => {
          queries.push(text)

          if (text.startsWith("WITH t AS MATERIALIZED")) {
            return Effect.succeed([row])
          }

          return text.includes("SELECT p.sandbox_id") ? Effect.succeed([]) : Effect.die("unexpected SQL")
        })
      )

      const queue = yield* Queue.make(cycle.queue)
      const job = yield* Job.make({ name: "work", payload: Schema.String })
      const group = yield* Group.make("executor-test", { job })
      const api = yield* JobApi.make(group.name).pipe(JobApi.addGroup(group))
      const storage = yield* JobStorage
      const unavailable = () => Effect.fail(new JobStorageUnavailable())
      const unexpected = () => Effect.die("Worker invoked after activation expiry")

      const handlers = Group.handlers(group, (handlers) =>
        handlers.handle("job", () =>
          Effect.sync(() => {
            calls++
          })
        )
      )

      const worker = yield* Worker.make(api, { queues: [{ queue, concurrency: 2 }] }).pipe(
        Effect.provide(handlers),
        Effect.provideService(JobStorage, {
          ...storage,
          store: {
            ...storage.store,
            recoverExpired:
              cycle.active === 0
                ? unexpected
                : cycle.failure === "recovery"
                  ? unavailable
                  : storage.store.recoverExpired,
            claim: (input) => {
              if (cycle.active === 0 || cycle.failure === "recovery") {
                return Effect.die("Claim requires an active queue and successful recovery")
              }

              return cycle.failure === "claim" ? unavailable() : storage.store.claim(input)
            }
          }
        })
      )

      if (cycle.active > 0 && !cycle.failure) {
        const producer = yield* Producer.make("executor.test").pipe(Producer.withSlot("one", job, { queue }))

        for (let i = 0; i < Executor.limits.claimLimit; i++) {
          yield* producer.enqueueStandalone({ slot: "one", operationId: `work-${i}`, payload: "value" })
        }
      }

      const result = yield* Executor.run("executor_test", cycle.queue).pipe(
        Effect.provideService(SqlClient, sql),
        Effect.provideService(Worker.JobWorker, worker),
        Effect.provideService(Executor.ExecutionHints, {
          reconcile: Effect.sync(() => {
            hints++
          })
        }),
        Effect.provideService(WakeAlarm, {
          set: (at) =>
            Effect.sync(() => {
              alarms.push(at - start)
            }),
          clear: Effect.sync(() => {
            alarms.push("clear")
          })
        })
      )

      return { result, alarms, queries, calls, hints }
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          memoryLayer,
          Documents.keysLayer,
          // Traffic generation needs the configured jobs service. Enqueue and
          // worker storage must both come from the same memory layer.
          Layer.effect(
            Jobs.PostgreSqlJobs,
            Jobs.make({ operationResponseBudget: Duration.millis(100) })
          ).pipe(Layer.provide(Layer.mock(PostgreSqlApplication, {})))
        ).pipe(Layer.provideMerge(TestClock.layer()))
      )
    )
  )

describe("executor alarm decisions", () => {
  it.each(Executor.queueNames)("retires %s without generation, dispatch or hints", async (queue) => {
    const cycle = await exercise({ queue, active: 0 })
    expect(cycle.result._tag).toBe("Retired")
    expect(cycle.alarms).toEqual(["clear"])
    expect(cycle.queries).toHaveLength(1)
    expect(cycle.hints).toBe(0)
    expect(cycle.calls).toBe(0)
  })

  const queue = "playground-media"

  it("schedules a short follow-up after reaching the real claim limit", async () => {
    const cycle = await exercise({ queue, active: 15_000, overdue: "due" })
    expect(cycle.result).toMatchObject({ _tag: "MoreWork", claimed: 10 })
    expect(cycle.calls).toBe(10)
    expect(cycle.hints).toBe(1)
    expect(cycle.alarms).toEqual([5000, 100])
  })

  it.each([400, 15_000])("bounds prearm and backoff by the %i ms activation", async (active) => {
    const cycle = await exercise({ queue, active, failure: "recovery" })
    expect(cycle.result).toMatchObject({ _tag: "Backoff", phase: "recovery" })
    expect(cycle.alarms).toEqual(active === 400 ? [400, 400] : [5000, 1000])
  })

  describe.each(["recovery", "claim"] as const)("%s failure", (failure) => {
    it.each(["due", "recovery", "generate"] as const)("backs off despite overdue %s", async (overdue) => {
      const cycle = await exercise({ queue, active: 15_000, failure, overdue })
      expect(cycle.result).toMatchObject({ _tag: "Backoff", phase: failure })
      expect(cycle.alarms).toEqual([5000, 1000])
    })
  })
})
