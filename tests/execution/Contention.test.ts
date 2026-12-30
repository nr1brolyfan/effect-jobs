import { assert, expect, it } from "@effect/vitest"
import * as Array from "effect/Array"
import * as Boolean from "effect/Boolean"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import * as TestClock from "effect/testing/TestClock"
import { Job, Jobs, Policy } from "../../src/index.ts"
import * as TestJobs from "../../src/TestJobs.ts"

const Work = Job.make("Work", { input: Schema.String, success: Schema.String })
const options = { concurrency: { limit: 1, key: (value: string) => value } }
const handler = Work.handle(Effect.succeed, options)
const pass = () => Jobs.drain({ limit: 1 }).pipe(Effect.provide(Jobs.worker(handler)))

const layer = Jobs.client(Work).pipe(Layer.provideMerge(TestJobs.layer))

it.effect("reaches an independent key on restart and keeps deadline and lease wakes while blocked", () =>
  Effect.gen(function* () {
    const store = yield* Jobs.Store
    const policy = yield* Policy.resolve("Work@1", options)
    const busy = yield* policy.forInput("busy")
    const holder = yield* Work.submit("busy")
    const expiring = yield* Work.submit("busy", { deadline: 100 })

    yield* Effect.forEach(Array.range(1, 100), () => Work.submit("busy"), {
      discard: true
    })

    const other = yield* Work.submit("free")

    yield* Effect.forEach(
      yield* store.pendingRoutes([Work], 103),
      (ticket) =>
        Boolean.match(ticket.row.id === other.id, {
          onTrue: () => policy.forInput("free"),
          onFalse: () => Effect.succeed(busy)
        }).pipe(Effect.flatMap((route) => store.route(ticket, route))),
      { discard: true }
    )

    const [ticket] = yield* store.candidates([Work], 1)
    assert.ok(ticket)
    yield* store.claim({ ticket, worker: "holder", lease: 300 })
    expect(yield* pass()).toMatchObject({ started: 1, nextWakeUp: 100 })
    expect(yield* other.await).toBe("free")
    yield* TestClock.adjust(100)
    expect(yield* pass()).toMatchObject({ started: 0, recovered: 1, nextWakeUp: 300 })
    expect((yield* expiring.status)._tag).toBe("Expired")
    yield* TestClock.adjust(200)
    expect(yield* pass()).toMatchObject({ started: 1, recovered: 1, nextWakeUp: 0 })
    expect((yield* holder.status).recoveries).toBe(1)
  }).pipe(Effect.provide(layer))
)
