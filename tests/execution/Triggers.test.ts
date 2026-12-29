import { Deferred, Effect, Fiber, Layer, Schema, Stream } from "effect"
import { TestClock } from "effect/testing"
import { expect, it } from "vitest"
import { Job, Jobs, Trigger } from "../../src/index.js"
import * as TestJobs from "../../src/TestJobs.js"

const Refresh = Job.make("Refresh", { input: Schema.String })
const RefreshV2 = Job.make("Refresh", { input: Schema.String, version: 2 })
const catalog = Jobs.make("RefreshJobs").pipe(Jobs.add(Refresh), Jobs.add(RefreshV2))
const handler = Refresh.handle(() => Effect.void)

const layer = Layer.merge(Jobs.client(catalog), Jobs.Admin.layer).pipe(
  Layer.provideMerge(TestJobs.layer),
  Layer.provideMerge(TestClock.layer())
)

const run = <A, E>(effect: Effect.Effect<A, E, Jobs.Client | Jobs.Admin | Jobs.Store>) =>
  Effect.runPromise(Effect.provide(effect, layer))

const drain = Jobs.drain().pipe(Effect.provide(Jobs.worker(handler)))

it("updates input and contract version without replaying the same logical occurrence", () =>
  run(
    Effect.gen(function* () {
      const base = { id: "revision", job: Refresh, startsAt: 0, every: 10 }
      const trigger = yield* Trigger.upsert({ ...base, input: "first" })
      expect((yield* drain).triggered).toBe(1)
      yield* Trigger.upsert({ ...base, input: "second" })
      yield* Refresh.submit("independent")
      expect(yield* drain).toMatchObject({ triggered: 0, started: 1 })
      yield* TestClock.adjust(10)
      expect((yield* drain).triggered).toBe(1)

      const upgraded = Jobs.drain().pipe(Effect.provide(Jobs.worker(RefreshV2.handle(() => Effect.void))))
      yield* Trigger.upsert({ ...base, input: "third", job: RefreshV2 })
      expect((yield* upgraded).triggered).toBe(0)
      expect(yield* trigger.nextRun).toBe(20)
      yield* TestClock.adjust(10)
      expect((yield* upgraded).triggered).toBe(1)
    })
  ))

it("reinstalls a removed trigger without cancelling or duplicating a retained occurrence", () =>
  run(
    Effect.gen(function* () {
      const base = { id: "removed", job: Refresh, startsAt: 0, every: 10, overlap: "replace" } as const
      const trigger = yield* Trigger.upsert({ ...base, input: "original" })
      const store = yield* Jobs.Store
      expect(yield* store.tick([Refresh], 1)).toBe(1)
      yield* trigger.remove
      yield* Trigger.upsert({ ...base, input: "updated" })
      const inputs: string[] = []

      const worker = Jobs.worker(
        Refresh.handle((input) =>
          Effect.sync(() => {
            inputs.push(input)
          })
        )
      )

      expect(yield* Jobs.drain().pipe(Effect.provide(worker))).toMatchObject({ triggered: 0, started: 1 })
      expect(inputs).toEqual(["original"])
      expect(yield* trigger.nextRun).toBe(10)
    })
  ))

it("retains the frontier through exhaustion, cleanup, pause and changes of schedule", () =>
  run(
    Effect.gen(function* () {
      const base = { id: "ended", job: Refresh, input: "a", startsAt: 0 }
      yield* TestClock.adjust(30_000)
      const trigger = yield* Trigger.upsert({ ...base, every: 10_000, endsAt: 30_000 })
      expect((yield* drain).triggered).toBe(1)
      expect(yield* trigger.nextRun).toBeNull()
      yield* TestClock.adjust("24 hours")
      const admin = yield* Jobs.Admin
      expect((yield* admin.cleanup({ limit: 1 })).removed).toBe(1)
      yield* Trigger.upsert({ ...base, every: 1, endsAt: 5 })
      expect(yield* trigger.nextRun).toBeNull()
      yield* trigger.pause
      yield* Trigger.upsert({ ...base, every: 7_000, startsAt: 1_000, missed: "catch-up" })
      expect(yield* trigger.nextRun).toBeNull()
      yield* trigger.resume
      expect(yield* trigger.nextRun).toBe(36_000)
      yield* Trigger.upsert({ ...base, cron: "* * * * *", missed: "catch-up", limit: 2 })
      expect(yield* trigger.nextRun).toBe(60_000)
      expect((yield* drain).triggered).toBe(1)
      expect(yield* trigger.nextRun).toBeNull()
      yield* Trigger.upsert({ ...base, every: 10_000, limit: 3 })
      expect(yield* trigger.nextRun).toBe(70_000)
    })
  ))

it("replaces a queued successor while the running owner still holds its lease", () =>
  run(
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>()
      const slow = Refresh.handle(() => Effect.andThen(Deferred.succeed(entered, undefined), Effect.never))

      yield* Trigger.upsert({
        id: "live",
        job: Refresh,
        input: "a",
        startsAt: 0,
        every: 10,
        overlap: "replace"
      })

      const owner = yield* Effect.forkChild(Jobs.drain({ limit: 1 }).pipe(Effect.provide(Jobs.worker(slow))))
      yield* Deferred.await(entered)
      const once = Jobs.drain({ limit: 1 }).pipe(Effect.provide(Jobs.worker(handler)))
      yield* TestClock.adjust(10)
      expect(yield* once).toMatchObject({ triggered: 1, started: 0, nextWakeUp: 20 })
      yield* TestClock.adjust(10)
      expect(yield* once).toMatchObject({ triggered: 1, started: 0 })
      const admin = yield* Jobs.Admin
      const rows = yield* Stream.runCollect(admin.runs())
      expect(rows.map((row) => row._tag)).toEqual(["CancelRequested", "Cancelled", "Queued"])
      yield* Fiber.interrupt(owner)
    })
  ))

it("cancels a backlog from another policy in bounded passes before inserting its replacement", () =>
  run(
    Effect.gen(function* () {
      const storage = yield* Jobs.Store
      const admin = yield* Jobs.Admin
      const base = { id: "backlog", job: Refresh, input: "a", startsAt: 0, every: 10 }
      const trigger = yield* Trigger.upsert({ ...base, overlap: "allow", missed: "catch-up" })
      yield* TestClock.adjust(40)
      expect(yield* storage.tick([Refresh], 5)).toBe(5)
      yield* Trigger.upsert({ ...base, overlap: "replace" })
      yield* TestClock.adjust(10)
      expect(yield* storage.tick([Refresh], 1)).toBe(0)
      expect(yield* trigger.nextRun).toBe(50)
      expect(yield* Stream.runCollect(admin.runs({ status: "Cancelled" }))).toHaveLength(2)
      expect(yield* storage.tick([Refresh], 1)).toBe(0)
      expect(yield* storage.tick([Refresh], 1)).toBe(1)
      expect(yield* trigger.nextRun).toBe(60)
      expect(yield* Stream.runCollect(admin.runs({ status: "Cancelled" }))).toHaveLength(5)
      expect((yield* drain).started).toBe(1)
    })
  ))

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
      yield* Trigger.upsert({ ...base, id: "skip", startsAt: 55, missed: "catch-up", limit: 1 })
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
