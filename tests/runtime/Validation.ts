import { assert, expect } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import * as Model from "../../src/core/Model.ts"
import { Job, Jobs, Trigger } from "../../src/index.ts"

const Work = Job.make("Work", { success: Schema.String })
const Batch = Job.make("Batch", { success: Schema.Array(Work.success) })
const catalog = Jobs.make("Validation").pipe(Jobs.add(Work), Jobs.add(Batch))
const audit = (key: string) => ({ key, actor: "support", reason: "incident" })

const addresses = Effect.gen(function* () {
  const admin = yield* Jobs.Admin
  const store = yield* Jobs.Store
  const first = yield* Jobs.transaction(Work.submit())
  const queued = yield* first.status

  // Simulate a JavaScript caller dropping the ID from an otherwise valid address.
  const address = { name: Work.name, version: Work.version, id: first.id }
  Reflect.deleteProperty(address, "id")
  const missing = Work.run(address.id)
  expect((yield* Effect.flip(missing.status))._tag).toBe("NotFound")
  expect((yield* Effect.flip(Stream.runCollect(missing.events)))._tag).toBe("NotFound")
  expect((yield* Effect.flip(Stream.runCollect(missing.children)))._tag).toBe("NotFound")
  expect((yield* Effect.flip(missing.cancel))._tag).toBe("NotFound")
  expect((yield* Effect.flip(missing.pause))._tag).toBe("NotFound")
  expect((yield* Effect.flip(missing.reschedule({ delay: 100 })))._tag).toBe("NotFound")
  expect((yield* Effect.flip(store.change(address, Model.Command.Cancel())))._tag).toBe("NotFound")
  expect(yield* first.status).toEqual(queued)

  const paused = yield* first.pause
  expect((yield* Effect.flip(missing.resume))._tag).toBe("NotFound")
  expect(yield* first.status).toEqual(paused)

  const cancelled = yield* first.cancel
  expect((yield* Effect.flip(missing.retry()))._tag).toBe("NotFound")

  const refused = audit("missing")

  yield* Effect.forEach(
    [
      admin.cancel(address.id, refused),
      admin.pauseRun(address.id, refused),
      admin.resumeRun(address.id, refused),
      admin.reschedule(address.id, { delay: 0 }, refused),
      admin.retry(address.id, refused)
    ],
    Effect.fnUntraced(function* (change) {
      expect((yield* Effect.flip(change))._tag).toBe("Invalid")
      expect(yield* admin.receipt(refused.key)).toBeUndefined()
    }),
    { discard: true }
  )

  yield* Effect.forEach(
    ["all", false, null, undefined],
    Effect.fnUntraced(function* (children) {
      const options = { ...audit("retry"), children: "failed" } as const
      Reflect.set(options, "children", children)
      const invalid = { _tag: "Invalid", field: "children" }
      expect(yield* Effect.flip(first.retry(options))).toMatchObject(invalid)
      expect(yield* Effect.flip(admin.retry(first.id, options))).toMatchObject(invalid)
      expect(yield* admin.receipt(options.key)).toBeUndefined()
    }),
    { discard: true }
  )

  expect(yield* Stream.runCollect(admin.runs())).toEqual([cancelled])
  const retry = yield* admin.retry(first.id, audit("retry"))
  expect(retry.previousId).toBe(first.id)
  expect((yield* admin.receipt("retry"))?.request.failedChildren).toBe(false)
  yield* Work.run(retry.id).cancel
})

const identifiers = Effect.gen(function* () {
  const admin = yield* Jobs.Admin
  const key = "task:\uFFFD"
  const original = yield* Jobs.transaction(Work.submit(undefined, { key }))
  const valid = yield* Trigger.upsert({ id: key, job: Work, every: "1 day" })
  const next = yield* valid.nextRun

  yield* Effect.forEach(
    ["task:\uD800", "task:\uDFFF"],
    Effect.fnUntraced(function* (id) {
      const submit = Jobs.transaction(Work.submit(undefined, { key: id }))
      expect(yield* Effect.flip(submit)).toMatchObject({ _tag: "Invalid", field: "key" })
      const upsert = Trigger.upsert({ id, job: Work, every: "1 hour" })
      expect((yield* Effect.flip(upsert))._tag).toBe("Invalid")
      const trigger = Trigger.get(id)
      const invalid = { _tag: "Invalid", field: "trigger.id" }
      expect(yield* Effect.flip(trigger.nextRun)).toMatchObject(invalid)
      expect(yield* Effect.flip(trigger.pause)).toMatchObject(invalid)
      expect(yield* Effect.flip(trigger.resume)).toMatchObject(invalid)
      expect(yield* Effect.flip(trigger.remove)).toMatchObject(invalid)
      expect((yield* Effect.flip(admin.removeTrigger(id, audit("remove"))))._tag).toBe("Invalid")
      expect(yield* admin.receipt("remove")).toBeUndefined()
    }),
    { discard: true }
  )

  expect(yield* valid.nextRun).toBe(next)
  expect((yield* Jobs.transaction(Work.submit(undefined, { key }))).id).toBe(original.id)
  yield* original.cancel
})

const family = Effect.gen(function* () {
  const admin = yield* Jobs.Admin
  const plan = Batch.handle(() => Effect.succeed(Job.children(Work, { inputs: [undefined] })))
  const batch = yield* Jobs.transaction(Batch.submit())
  yield* batch.reschedule({ delay: 0 })
  yield* Jobs.drain().pipe(Effect.provide(Jobs.worker(plan)))
  const [queued] = yield* Stream.runCollect(batch.children)
  assert.ok(queued)
  const child = Work.run(queued.id)
  const conflict = { _tag: "Conflict", reason: "state" }
  expect(yield* Effect.flip(child.reschedule({ delay: 100 }))).toMatchObject(conflict)
  expect(yield* child.status).toEqual(queued)
  const paused = yield* child.pause
  const reschedule = admin.reschedule(child.id, { delay: 0 }, audit("child"))
  expect(yield* Effect.flip(reschedule)).toMatchObject(conflict)
  expect((yield* admin.receipt("child"))?.outcome).toBe("StateConflict")
  expect(yield* child.status).toEqual(paused)
  yield* batch.pause
  expect(yield* Effect.flip(batch.reschedule({ delay: 0 }))).toMatchObject(conflict)
  yield* batch.resume
  yield* child.cancel
  const retry = yield* admin.retry(batch.id, { ...audit("selective"), children: "failed" })
  expect(retry._tag).toBe("WaitingForChildren")
  expect((yield* admin.receipt("selective"))?.request.failedChildren).toBe(true)
  const handler = Work.handle(() => Effect.succeed("done"))
  yield* Jobs.drain().pipe(Effect.provide(Jobs.worker(handler)))
  expect(yield* Batch.run(retry.id).await).toEqual(["done"])
})

export const exercise = Effect.gen(function* () {
  yield* addresses
  yield* family
  yield* identifiers
}).pipe(Effect.provide(Jobs.client(catalog)))
