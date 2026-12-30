import { expect, it } from "@effect/vitest"
import * as Array from "effect/Array"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Stream from "effect/Stream"
import { Jobs } from "../../src/index.ts"
import * as TestJobs from "../../src/TestJobs.ts"
import { exercise } from "./Administration.ts"

const layer = Jobs.Admin.layer.pipe(Layer.provideMerge(TestJobs.layer))

it.effect("replays operator receipts after rollback, concurrent duplicate commands and cleanup", () =>
  Effect.provide(exercise, layer)
)

it.effect("bounds history pages, checks audit data and isolates keys per namespace", () =>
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
      Array.makeBy(205, (i) => String(i)),
      (key) => admin.resume("mail", { ...audit, key }),
      { discard: true }
    )

    const history = yield* Stream.runCollect(admin.history())
    expect(history).toHaveLength(206)
    expect(Option.map(Array.last(history), (item) => item.request.key)).toEqual(Option.some("204"))
  }).pipe(Effect.provide(layer))
)
