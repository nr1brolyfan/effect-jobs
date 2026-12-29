import { Effect, Layer, Schema, Stream } from "effect"
import { TestClock } from "effect/testing"
import { expect, it } from "vitest"
import { Job, Jobs, Trigger } from "../../src/index.js"
import * as TestJobs from "../../src/TestJobs.js"

const Refresh = Job.make("Refresh", { input: Schema.String })
const handler = Refresh.handle(() => Effect.void)

const layer = Layer.merge(Jobs.client(Refresh), Jobs.Admin.layer).pipe(
  Layer.provideMerge(TestJobs.layer),
  Layer.provideMerge(TestClock.layer())
)

const run = <A, E>(effect: Effect.Effect<A, E, Jobs.Client | Jobs.Admin | Jobs.Store>) =>
  Effect.runPromise(Effect.provide(effect, layer))

const drain = Jobs.drain().pipe(Effect.provide(Jobs.worker(handler)))

it("installs a schedule once, respects pause through restarts, and keeps independent history", () =>
  run(
    Effect.gen(function* () {
      const hourly = Trigger.make("reports", { job: Refresh, input: "reports", every: "1 hour", limit: 2 })
      const invoke = Jobs.drain().pipe(Effect.provide(Jobs.worker(handler, hourly)))
      const trigger = Trigger.get("reports")
      expect((yield* invoke).nextWakeUp).toBe(3_600_000)
      yield* TestClock.adjust("1 hour")
      expect((yield* invoke).triggered).toBe(1)
      expect((yield* invoke).triggered).toBe(0)
      yield* trigger.pause
      yield* TestClock.adjust("2 hours")
      expect((yield* invoke).started).toBe(0)
      expect(yield* trigger.nextRun).toBeNull()
      yield* trigger.resume
      expect((yield* invoke).started).toBe(1)
      expect(yield* trigger.nextRun).toBeNull()
      yield* trigger.remove
      expect((yield* Effect.flip(trigger.nextRun))._tag).toBe("NotFound")
      const admin = yield* Jobs.Admin
      const rows = yield* Stream.runCollect(admin.runs())
      expect(rows.map((row) => row.triggerId)).toEqual(["reports", "reports"])
      expect(rows[0]!.id).not.toBe(rows[1]!.id)
    })
  ))

it("bounds catch-up by the invocation batch and skips a missed occurrence when requested", () =>
  run(
    Effect.gen(function* () {
      const base = { job: Refresh, input: "a", every: 10 }
      const catchUp = yield* Trigger.upsert({ ...base, id: "catch", overlap: "allow", missed: "catch-up" })
      yield* TestClock.adjust(55)
      const short = Jobs.drain({ limit: 2 }).pipe(Effect.provide(Jobs.worker(handler)))
      expect((yield* short).triggered).toBe(2)
      expect(yield* catchUp.nextRun).toBe(30)
      expect((yield* short).triggered).toBe(2)
      expect((yield* short).triggered).toBe(1)
      yield* catchUp.remove
      const skip = yield* Trigger.upsert({ ...base, id: "skip", missed: "skip" })
      yield* TestClock.adjust(55)
      expect((yield* drain).triggered).toBe(0)
      expect(yield* skip.nextRun).toBe(115)
      yield* TestClock.adjust(5)
      expect((yield* drain).triggered).toBe(1)
    })
  ))

it("uses the supplied time zone across a DST overlap and rejects invalid cron definitions", () =>
  run(
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-10-25T00:00:00Z"))
      const base = { job: Refresh, input: "a", id: "warsaw", timeZone: "Europe/Warsaw" }
      const trigger = yield* Trigger.upsert({ ...base, cron: "30 2 * * *" })
      expect(yield* trigger.nextRun).toBe(Date.parse("2026-10-25T00:30:00Z"))
      yield* TestClock.adjust("30 minutes")
      expect((yield* drain).triggered).toBe(1)
      expect(yield* trigger.nextRun).toBe(Date.parse("2026-10-26T01:30:00Z"))
      expect((yield* Effect.flip(Trigger.upsert({ ...base, cron: "not cron" })))._tag).toBe("Invalid")

      expect(
        (yield* Effect.flip(Trigger.upsert({ ...base, cron: "* * * * *", timeZone: "no/such" })))._tag
      ).toBe("Invalid")
    })
  ))

it("serializes trigger runs in queue mode and skips or replaces pending runs", () =>
  run(
    Effect.gen(function* () {
      const admin = yield* Jobs.Admin
      yield* admin.pause("default", { key: "hold", actor: "on-call", reason: "maintenance" })

      for (const overlap of ["queue", "replace", "skip"] as const) {
        yield* Trigger.upsert({ id: overlap, job: Refresh, input: "a", every: 10, overlap })
      }

      yield* TestClock.adjust(10)
      expect((yield* drain).triggered).toBe(3)
      yield* TestClock.adjust(10)
      expect((yield* drain).triggered).toBe(2)
      const pending = yield* Stream.runCollect(admin.runs())

      expect(pending.filter((row) => row.triggerId === "replace").map((row) => row._tag)).toEqual([
        "Cancelled",
        "Queued"
      ])

      expect(pending.filter((row) => row.triggerId === "queue")).toHaveLength(2)
      yield* admin.resume("default", { key: "release", actor: "on-call", reason: "restored" })
      expect((yield* drain).started).toBe(4)
    })
  ))
