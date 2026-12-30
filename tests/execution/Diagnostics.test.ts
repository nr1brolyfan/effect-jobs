import { assert, expect, it } from "@effect/vitest"
import * as Arr from "effect/Array"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Metric from "effect/Metric"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as TestClock from "effect/testing/TestClock"
import { Job, Jobs } from "../../src/index.js"
import * as TestJobs from "../../src/TestJobs.js"

const Work = Job.make("Work", { input: Schema.String, queue: "mail" })
const Batch = Job.make("Batch", { success: Schema.Array(Schema.Void) })
const catalog = Jobs.make("Jobs").pipe(Jobs.add(Batch), Jobs.add(Work))

const layer = Layer.merge(Jobs.Admin.layer, Jobs.client(catalog)).pipe(Layer.provideMerge(TestJobs.layer))

it.effect(
  "reports storage-relative ages and incomplete coverage without exposing private data or overwriting gauges",
  () =>
    Effect.gen(function* () {
      const admin = yield* Jobs.Admin
      const batch = yield* Batch.submit()
      const parent = Batch.handle(() => Effect.succeed(Job.children(Work, { inputs: ["PRIVATE_INPUT"] })))
      yield* Jobs.drain({ limit: 1 }).pipe(Effect.provide(Jobs.worker(parent)))
      yield* Work.submit("private", { delay: 5000 })
      yield* Work.submit("expired", { deadline: 100 })
      const held = yield* Work.submit("held")
      yield* held.pause
      yield* admin.pause("mail", { key: "request", actor: "actor", reason: "incident" })
      yield* TestClock.adjust(1000)
      const first = yield* admin.diagnostics({ limit: 2, supported: [Batch], publish: true })

      expect(first).toMatchObject({
        inspected: 2,
        waitingForChildren: 1,
        depth: 1,
        pausedQueuesDepth: 1,
        oldestPendingMillis: 1000,
        unsupported: 1,
        missing: [{ name: "Work", version: 1 }]
      })

      assert.ok(first.next !== null)
      expect(first.next).toBeGreaterThan(0)
      const rest = yield* admin.diagnostics({ after: first.next, supported: catalog.jobs })

      expect(rest).toMatchObject({
        inspected: 3,
        depth: 2,
        due: 0,
        pausedRuns: 1,
        elapsedDeadlines: 1,
        unsupported: 0,
        next: null
      })

      const mail = yield* admin.diagnostics({ queue: "mail" })

      expect(mail).toMatchObject({
        inspected: 4,
        depth: 3,
        due: 1,
        unsupported: null,
        waitingForChildren: 0
      })

      const stringify = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))
      expect(yield* stringify(first)).not.toContain("PRIVATE_")
      expect((yield* batch.status)._tag).toBe("WaitingForChildren")

      yield* Effect.forEach(
        [
          { limit: 0 },
          { limit: 501 },
          { after: -1 },
          { after: 1, publish: true },
          { queue: "mail", publish: true }
        ],
        (options) =>
          Effect.gen(function* () {
            expect((yield* Effect.flip(admin.diagnostics(options)))._tag).toBe("Invalid")
          }),
        { discard: true }
      )

      const samples = yield* Metric.snapshot

      const gauge = (id: string) =>
        Option.getOrUndefined(Arr.findFirst(samples, (sample) => sample.id === `effect_jobs_${id}`))?.state

      expect(gauge("diagnostics_saturated")).toMatchObject({ value: 1 })
      expect(gauge("queue_depth")).toMatchObject({ value: 1 })
      expect(gauge("oldest_pending_millis")).toMatchObject({ value: 1000 })
      expect(yield* stringify(samples)).not.toContain("PRIVATE_")
    }).pipe(
      Effect.provide(layer),
      Effect.provideService(Metric.MetricRegistry, new Map()),
      Effect.provideService(Metric.CurrentMetricAttributes, { user: "PRIVATE_USER" })
    )
)
