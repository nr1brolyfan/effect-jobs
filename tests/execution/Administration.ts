import { expect } from "@effect/vitest"
import * as Array from "effect/Array"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import { assert } from "vitest"
import { Job, Jobs, Trigger } from "../../src/index.js"

const Dispatch = Job.make("Dispatch", { input: Schema.String, error: Schema.Literal("Failed") })

const worker = Jobs.worker(
  Dispatch.handle(() => Effect.fail("Failed" as const), {
    retention: { failure: 0 }
  })
)

const audit = (key: string) => ({ key, actor: "support:1", reason: "incident:2" })

/** Run identically on memory, PostgreSQL and SQLite, including unconfirmed command replay. */
export const exercise = Effect.gen(function* () {
  const admin = yield* Jobs.Admin
  const run = yield* Jobs.transaction(Dispatch.submit("PRIVATE", { metadata: { credential: "SECRET" } }))
  const pause = admin.pauseRun(run.id, { ...audit("hold"), revision: 1 })

  yield* Effect.ignore(Jobs.transaction(Effect.andThen(pause, Effect.fail("outer rollback"))))
  expect(yield* admin.receipt("hold")).toBeUndefined()
  expect((yield* run.status)._tag).toBe("Queued")

  const paused = yield* pause
  expect(paused).toMatchObject({ _tag: "Paused", revision: 2 })
  expect(yield* admin.inspect(run.id)).toEqual(paused)
  expect(yield* Stream.runCollect(admin.events(run.id, 1))).toMatchObject([{ action: "Paused" }])

  const stale = admin.cancel(run.id, { ...audit("stale"), revision: 1 })
  expect(yield* Effect.flip(stale)).toMatchObject({ _tag: "Conflict", reason: "revision" })
  expect((yield* admin.receipt("stale"))?.outcome).toBe("RevisionConflict")
  expect((yield* admin.reschedule(run.id, { delay: 0 }, audit("now")))._tag).toBe("Paused")
  yield* admin.resumeRun(run.id, audit("continue"))
  expect(yield* pause).toEqual(paused)
  expect((yield* run.status)._tag).toBe("Queued")
  expect(yield* Effect.flip(admin.cancel(run.id, audit("hold")))).toMatchObject({ reason: "key" })

  yield* Jobs.drain()
  const failed = yield* admin.inspect(run.id)
  expect(failed).toMatchObject({ _tag: "Failed", failure: "Domain", attempt: 1 })
  const retry = admin.retry(run.id, { ...audit("again"), revision: failed.revision })
  const copies = yield* Effect.forEach([0, 1, 2, 3], () => retry, { concurrency: 4 })
  expect(new Set(Array.map(copies, (row) => row.id)).size).toBe(1)
  const successor = copies[0]
  assert.ok(successor)
  expect(successor.previousId).toBe(run.id)
  expect((yield* admin.cleanup({ limit: 1 })).removed).toBe(1)
  expect(yield* retry).toEqual(successor)
  expect((yield* Effect.flip(admin.inspect(run.id)))._tag).toBe("NotFound")
  expect((yield* Effect.flip(admin.retry(run.id, audit("absent"))))._tag).toBe("NotFound")
  expect((yield* admin.receipt("absent"))?.outcome).toBe("NotFound")

  const history = yield* Stream.runCollect(admin.history(run.id))

  expect(Array.map(history, (receipt) => receipt.request.key)).toEqual([
    "hold",
    "stale",
    "now",
    "continue",
    "again",
    "absent"
  ])

  expect(
    yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(history).pipe(Effect.orDie)
  ).not.toMatch(/PRIVATE|SECRET/)

  expect(Array.map(yield* Stream.runCollect(admin.runs()), (row) => row.id)).toEqual([successor.id])
  expect((yield* admin.cancel(successor.id, audit("stop")))._tag).toBe("Cancelled")
  expect((yield* Effect.flip(admin.pauseRun(successor.id, audit("refused"))))._tag).toBe("Conflict")
  expect((yield* admin.receipt("refused"))?.outcome).toBe("StateConflict")

  yield* admin.pause("mail", audit("maintenance"))
  yield* admin.resume("mail", audit("restored"))
  yield* admin.pause("mail", audit("maintenance"))
  expect(yield* admin.isPaused("mail")).toBe(false)
  expect(yield* Stream.runCollect(admin.history("mail"))).toHaveLength(2)

  const hourly = yield* Trigger.upsert({ id: "hourly", every: "1 hour", job: Dispatch, input: "PRIVATE" })
  const next = yield* hourly.nextRun
  yield* admin.pauseTrigger(hourly.id, audit("suspend"))
  expect(yield* hourly.nextRun).toBeNull()
  yield* admin.resumeTrigger(hourly.id, audit("restore"))
  expect(yield* hourly.nextRun).toBe(next)
  const remove = admin.removeTrigger(hourly.id, audit("remove"))
  yield* remove
  expect((yield* Effect.flip(admin.pauseTrigger(hourly.id, audit("missing"))))._tag).toBe("NotFound")
  yield* Trigger.upsert({ id: hourly.id, every: "1 hour", job: Dispatch, input: "OTHER" })
  yield* remove
  expect(yield* hourly.nextRun).toBeGreaterThan(0)
  expect(yield* Stream.runCollect(admin.history(hourly.id))).toHaveLength(4)
}).pipe(Effect.provide(Layer.merge(Jobs.client(Dispatch), worker)))
