import { Effect, Layer, Schema } from "effect"
import { TestClock } from "effect/testing"
import { expect, it } from "vitest"
import { Job, Jobs, Policy } from "../../src/index.js"
import * as TestJobs from "../../src/TestJobs.js"

const Work = Job.make("Work", { input: Schema.String, success: Schema.String })
const options = { concurrency: { limit: 1, key: (value: string) => value } }
const handler = Work.handle(Effect.succeed, options)
const pass = () => Jobs.drain({ limit: 1 }).pipe(Effect.provide(Jobs.worker(handler)))

const layer = Jobs.client(Work).pipe(
  Layer.provideMerge(TestJobs.layer),
  Layer.provideMerge(TestClock.layer())
)

it("reaches an independent key on restart and keeps deadline and lease wakes while blocked", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const store = yield* Jobs.Store
      const policy = yield* Policy.resolve("Work@1", options)
      const busy = yield* policy.forInput("busy")
      const holder = yield* Work.submit("busy")
      const expiring = yield* Work.submit("busy", { deadline: 100 })
      yield* Effect.forEach(Array.from({ length: 100 }), () => Work.submit("busy"), { discard: true })
      const other = yield* Work.submit("free")

      for (const ticket of yield* store.pendingRoutes([Work], 103)) {
        yield* store.route(ticket, ticket.row.id === other.id ? yield* policy.forInput("free") : busy)
      }

      const [ticket] = yield* store.candidates([Work], 1)
      yield* store.claim({ ticket: ticket!, worker: "holder", lease: 300 })
      expect(yield* pass()).toMatchObject({ started: 1, nextWakeUp: 100 })
      expect(yield* other.await).toBe("free")
      yield* TestClock.adjust(100)
      expect(yield* pass()).toMatchObject({ started: 0, recovered: 1, nextWakeUp: 300 })
      expect((yield* expiring.status)._tag).toBe("Expired")
      yield* TestClock.adjust(200)
      expect(yield* pass()).toMatchObject({ started: 1, recovered: 1, nextWakeUp: 0 })
      expect((yield* holder.status).recoveries).toBe(1)
    }).pipe(Effect.provide(layer))
  ))
