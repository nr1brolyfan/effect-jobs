import { expect, it } from "@effect/vitest"
import * as Arr from "effect/Array"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Layer from "effect/Layer"
import * as Match from "effect/Match"
import * as Ref from "effect/Ref"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import * as TestClock from "effect/testing/TestClock"
import { Job, Jobs, Trigger } from "../../src/index.ts"
import * as Engine from "../../src/storage/Engine.ts"
import * as Memory from "../../src/storage/Memory.ts"
import * as TestJobs from "../../src/TestJobs.ts"

const Refresh = Job.make("Refresh", { input: Schema.String })
const RefreshV2 = Job.make("Refresh", { input: Schema.String, version: 2 })
const catalog = Jobs.make("RefreshJobs").pipe(Jobs.add(Refresh), Jobs.add(RefreshV2))
const handler = Refresh.handle(() => Effect.void)

const layer = Layer.merge(Jobs.client(catalog), Jobs.Admin.layer).pipe(Layer.provideMerge(TestJobs.layer))

const drain = Jobs.drain().pipe(Effect.provide(Jobs.worker(handler)))

const recordingWorker = (inputs: Ref.Ref<ReadonlyArray<string>>) =>
  Jobs.worker(Refresh.handle((input) => Ref.update(inputs, Arr.append(input))))

it.effect("rolls back earlier static triggers when a later cron is invalid", () =>
  Effect.gen(function* () {
    const base = { job: Refresh, input: "a" }
    const first = Trigger.make("first", { ...base, every: 10 })
    const invalid = Trigger.make("second", { ...base, cron: "not cron" })
    const install = Layer.build(Jobs.worker(handler, first, invalid))
    expect((yield* Effect.flip(install))._tag).toBe("Invalid")
    expect((yield* Effect.flip(Trigger.get(first.id).nextRun))._tag).toBe("NotFound")
  }).pipe(Effect.provide(layer))
)

it.effect("rolls back a static installation on conflict and keeps the existing schedule", () =>
  Effect.gen(function* () {
    const base = { job: Refresh, input: "a", every: 10 }
    const existing = yield* Trigger.upsert({ ...base, id: "second" })
    const first = Trigger.make("first", base)
    const conflict = Trigger.make(existing.id, { ...base, every: 20 })
    const install = Layer.build(Jobs.worker(handler, first, conflict))
    expect(yield* Effect.flip(install)).toMatchObject({ _tag: "Invalid", field: "trigger.id" })
    expect((yield* Effect.flip(Trigger.get(first.id).nextRun))._tag).toBe("NotFound")
    expect(yield* existing.nextRun).toBe(10)
  }).pipe(Effect.provide(layer))
)

it.effect("updates input and contract version without replaying the same logical occurrence", () =>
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
  }).pipe(Effect.provide(layer))
)

it.effect("reinstalls a removed trigger without cancelling or duplicating a retained occurrence", () =>
  Effect.gen(function* () {
    const base = {
      id: "removed",
      job: Refresh,
      startsAt: 0,
      every: 10,
      overlap: "replace"
    } as const

    const trigger = yield* Trigger.upsert({ ...base, input: "original" })
    const store = yield* Jobs.Store
    expect(yield* store.tick([Refresh], 1)).toBe(1)
    yield* trigger.remove
    yield* Trigger.upsert({ ...base, input: "updated" })
    const inputs = yield* Ref.make<ReadonlyArray<string>>([])

    const once = Jobs.drain().pipe(Effect.provide(recordingWorker(inputs)))
    expect(yield* once).toMatchObject({ triggered: 0, started: 1 })
    expect(yield* Ref.get(inputs)).toEqual(["original"])
    expect(yield* trigger.nextRun).toBe(10)
  }).pipe(Effect.provide(layer))
)

it.effect("counts retained occurrences even when latest skips their slots on reinstallation", () =>
  Effect.gen(function* () {
    const base = { id: "latest", job: Refresh, input: "a", startsAt: 0, every: 10, limit: 1 }
    const trigger = yield* Trigger.upsert(base)
    expect((yield* drain).triggered).toBe(1)
    yield* trigger.remove
    yield* TestClock.adjust(30)
    const worker = Jobs.worker(handler, Trigger.make(base.id, { ...base, missed: "latest" }))

    expect(yield* Jobs.drain().pipe(Effect.provide(worker))).toMatchObject({
      triggered: 0,
      started: 0
    })

    expect(yield* trigger.nextRun).toBeNull()
    yield* trigger.remove
    yield* Trigger.upsert({ ...base, job: RefreshV2 })
    const store = yield* Jobs.Store
    expect(yield* store.tick([RefreshV2], 1)).toBe(1)
  }).pipe(Effect.provide(layer))
)

it.effect("counts each retained occurrence once across pages and catch-up", () =>
  Effect.gen(function* () {
    const store = yield* Jobs.Store
    const base = { id: "pages", job: Refresh, input: "a", startsAt: 0, every: 10 }
    const trigger = yield* Trigger.upsert({ ...base, overlap: "allow", missed: "catch-up" })
    yield* TestClock.adjust(1_000)
    expect(yield* store.tick([Refresh], 101)).toBe(101)
    yield* trigger.remove
    yield* TestClock.adjust(20)
    yield* Trigger.upsert({ ...base, overlap: "allow", missed: "catch-up", limit: 102 })
    expect(yield* store.tick([Refresh], 103)).toBe(1)
    expect(yield* trigger.nextRun).toBeNull()
  }).pipe(Effect.provide(layer))
)

it.effect("keeps the count for a later limit until both the trigger and its runs are removed", () =>
  Effect.gen(function* () {
    const base = { id: "history", job: Refresh, input: "a", startsAt: 0, every: 10 }
    const trigger = yield* Trigger.upsert(base)
    expect((yield* drain).triggered).toBe(1)
    yield* trigger.remove
    yield* Trigger.upsert(base)
    yield* TestClock.adjust("24 hours")
    const admin = yield* Jobs.Admin
    expect((yield* admin.cleanup({ limit: 1 })).removed).toBe(1)
    yield* Trigger.upsert({ ...base, limit: 1 })
    expect(yield* trigger.nextRun).toBeNull()
    yield* trigger.remove
    yield* Trigger.upsert({ ...base, limit: 1 })
    expect((yield* drain).triggered).toBe(1)
  }).pipe(Effect.provide(layer))
)

it.effect("retains the frontier through exhaustion, cleanup, pause and changes of schedule", () =>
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
  }).pipe(Effect.provide(layer))
)

it.effect("replaces a queued successor while the running owner still holds its lease", () =>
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
    expect(Arr.map(rows, (row) => row._tag)).toEqual(["CancelRequested", "Cancelled", "Queued"])
    yield* Fiber.interrupt(owner)
  }).pipe(Effect.provide(layer))
)

it.effect("executes only the replacement while draining a backlog in bounded pages", () =>
  Effect.gen(function* () {
    const storage = yield* Jobs.Store
    const admin = yield* Jobs.Admin
    const base = { id: "backlog", job: Refresh, startsAt: 0, every: 10 }

    const trigger = yield* Trigger.upsert({
      ...base,
      input: "old",
      overlap: "allow",
      missed: "catch-up"
    })

    yield* TestClock.adjust(40)
    expect(yield* storage.tick([Refresh], 5)).toBe(5)
    yield* Trigger.upsert({ ...base, input: "new", overlap: "replace" })
    yield* TestClock.adjust(10)
    const inputs = yield* Ref.make<ReadonlyArray<string>>([])

    const once = Jobs.drain({ limit: 1 }).pipe(Effect.provide(recordingWorker(inputs)))
    expect(yield* once).toMatchObject({ triggered: 0, started: 0 })
    expect(yield* trigger.nextRun).toBe(50)
    expect(yield* Stream.runCollect(admin.runs({ status: "Cancelled" }))).toHaveLength(2)
    expect(yield* once).toMatchObject({ triggered: 0, started: 0 })
    expect(yield* Stream.runCollect(admin.runs({ status: "Cancelled" }))).toHaveLength(4)
    expect(yield* once).toMatchObject({ triggered: 1, started: 1, settled: 1 })
    expect(yield* trigger.nextRun).toBe(60)
    expect(yield* Stream.runCollect(admin.runs({ status: "Cancelled" }))).toHaveLength(5)
    expect(yield* Ref.get(inputs)).toEqual(["new"])
  }).pipe(Effect.provide(layer))
)

it.effect.each(["remove", "upsert"])("wakes work released by %s during a paused replacement", (action) =>
  Effect.gen(function* () {
    const { client, queries } = yield* Memory.make
    const wakes = yield* Ref.make<ReadonlyArray<number>>([])
    const wake = (at: number) => Ref.update(wakes, Arr.append(at))
    const store = yield* Engine.make({ client: { ...client, wake }, queries })
    const inputs = yield* Ref.make<ReadonlyArray<string>>([])
    const services = Layer.merge(Jobs.client(Refresh), recordingWorker(inputs))

    yield* Effect.gen(function* () {
      const base = { id: "paused", job: Refresh, startsAt: 0, every: 10 }

      const trigger = yield* Trigger.upsert({
        ...base,
        input: "old",
        overlap: "allow",
        missed: "catch-up"
      })

      yield* TestClock.adjust(20)
      expect(yield* store.tick([Refresh], 3)).toBe(3)
      yield* Trigger.upsert({ ...base, input: "new", overlap: "replace" })
      yield* TestClock.adjust(10)
      const pass = Jobs.drain({ limit: 1 })
      expect(yield* pass).toMatchObject({ triggered: 0, started: 0 })
      yield* trigger.pause
      // Reconciliation can now cancel the last alarm: the remaining run is gated by cancelAfter.
      expect(yield* pass).toMatchObject({ started: 0, nextWakeUp: null })
      yield* Ref.set(wakes, [])
      yield* TestClock.adjust(5)

      yield* Match.value(action).pipe(
        Match.when("remove", () => trigger.remove),
        Match.orElse(() => Trigger.upsert({ ...base, input: "changed" }))
      )

      expect(yield* Ref.get(wakes)).toEqual([35])
      expect(yield* pass).toMatchObject({ triggered: 0, started: 1, nextWakeUp: null })
      expect(yield* Ref.get(inputs)).toEqual(["old"])
    }).pipe(Effect.provide(services), Effect.provideService(Jobs.Store, store))
  })
)

it.effect("finishes an admitted replacement even when a later occurrence becomes due between pages", () =>
  Effect.gen(function* () {
    const storage = yield* Jobs.Store
    const base = { id: "moving", job: Refresh, startsAt: 0, every: 10 }

    const trigger = yield* Trigger.upsert({
      ...base,
      input: "old",
      overlap: "allow",
      missed: "catch-up"
    })

    yield* TestClock.adjust(20)
    expect(yield* storage.tick([Refresh], 3)).toBe(3)
    yield* Trigger.upsert({ ...base, input: "new", overlap: "replace", missed: "skip" })
    yield* TestClock.adjust(10)
    const inputs = yield* Ref.make<ReadonlyArray<string>>([])
    const once = Jobs.drain({ limit: 1 }).pipe(Effect.provide(recordingWorker(inputs)))
    expect(yield* once).toMatchObject({ triggered: 0, started: 0 })
    yield* TestClock.adjust(10)
    expect(yield* once).toMatchObject({ triggered: 1, started: 1 })
    expect(yield* Ref.get(inputs)).toEqual(["new"])
    expect(yield* trigger.nextRun).toBe(40)
  }).pipe(Effect.provide(layer))
)

it.effect("installs a schedule once, respects pause through restarts, and keeps independent history", () =>
  Effect.gen(function* () {
    const hourly = Trigger.make("reports", {
      job: Refresh,
      input: "reports",
      every: "1 hour",
      limit: 2
    })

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
    expect(Arr.map(rows, (row) => row.triggerId)).toEqual(["reports", "reports"])
    expect(rows[0]?.id).not.toBe(rows[1]?.id)
  }).pipe(Effect.provide(layer))
)

it.effect("bounds catch-up by the invocation batch and skips a missed occurrence when requested", () =>
  Effect.gen(function* () {
    const base = { job: Refresh, input: "a", every: 10 }

    const catchUp = yield* Trigger.upsert({
      ...base,
      id: "catch",
      overlap: "allow",
      missed: "catch-up"
    })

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
  }).pipe(Effect.provide(layer))
)

it.effect("uses the supplied time zone across a DST overlap and rejects invalid cron definitions", () =>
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
  }).pipe(Effect.provide(layer))
)

it.effect("serializes trigger runs in queue mode and skips or replaces pending runs", () =>
  Effect.gen(function* () {
    const admin = yield* Jobs.Admin
    yield* admin.pause("default", { key: "hold", actor: "on-call", reason: "maintenance" })

    yield* Effect.forEach(
      ["queue", "replace", "skip"] as const,
      (overlap) =>
        Effect.gen(function* () {
          yield* Trigger.upsert({ id: overlap, job: Refresh, input: "a", every: 10, overlap })
        }),
      { discard: true }
    )

    yield* TestClock.adjust(10)
    expect((yield* drain).triggered).toBe(3)
    yield* TestClock.adjust(10)
    expect((yield* drain).triggered).toBe(2)
    const pending = yield* Stream.runCollect(admin.runs())

    expect(
      Arr.map(
        Arr.filter(pending, (row) => row.triggerId === "replace"),
        (row) => row._tag
      )
    ).toEqual(["Cancelled", "Queued"])

    expect(Arr.filter(pending, (row) => row.triggerId === "queue")).toHaveLength(2)
    yield* admin.resume("default", { key: "release", actor: "on-call", reason: "restored" })
    expect((yield* drain).started).toBe(4)
  }).pipe(Effect.provide(layer))
)
