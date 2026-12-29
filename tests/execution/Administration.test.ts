import { Effect, Layer, Stream } from "effect"
import { expect, it } from "vitest"
import { Jobs } from "../../src/index.js"
import * as TestJobs from "../../src/TestJobs.js"
import { exercise } from "./Administration.js"

const layer = Jobs.Admin.layer.pipe(Layer.provideMerge(TestJobs.layer))

it("replays operator receipts after rollback, concurrent duplicate commands and cleanup", () =>
  Effect.runPromise(Effect.provide(exercise, layer)))

it("bounds history pages, checks audit data and isolates keys per namespace", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const admin = yield* Jobs.Admin
      const audit = { key: "key", actor: "operator", reason: "maintenance" }

      expect(yield* Effect.flip(admin.pause("mail", { ...audit, actor: "" }))).toMatchObject({
        _tag: "Invalid"
      })

      expect((yield* Effect.flip(admin.pause("mail", { ...audit, reason: "   " })))._tag).toBe("Invalid")
      expect((yield* Effect.flip(admin.pause("mail", { ...audit, key: "a\nb" })))._tag).toBe("Invalid")
      expect(yield* admin.receipt("key")).toBeUndefined()
      yield* admin.pause("mail", audit)

      expect(yield* Effect.flip(admin.pause("mail", { ...audit, actor: "other" }))).toMatchObject({
        reason: "key"
      })

      const other = yield* Effect.provide(Jobs.Admin, layer, { local: true })
      expect(yield* other.isPaused("mail")).toBe(false)
      expect(yield* other.receipt("key")).toBeUndefined()
      yield* other.resume("mail", audit)

      yield* Effect.forEach(
        Array.from({ length: 205 }, (_, i) => String(i)),
        (key) => admin.resume("mail", { ...audit, key }),
        { discard: true }
      )

      const history = yield* Stream.runCollect(admin.history())
      expect(history).toHaveLength(206)
      expect(history.at(-1)?.request.key).toBe("204")
    }).pipe(Effect.provide(layer))
  ))
