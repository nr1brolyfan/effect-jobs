import { assert, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import * as TestClock from "effect/testing/TestClock"
import * as Handle from "../../src/core/Handle.ts"
import { Job, Jobs, Policy, Trigger } from "../../src/index.ts"

const Work = Job.make("RequiredWrite", { input: Schema.Int })
const failure = { _tag: "StorageError", operation: "write", outcome: "NotCommitted", reason: "Other" }

export const provide = (storage: Layer.Layer<Jobs.Store, Jobs.Invalid>) =>
  Layer.merge(Jobs.client(Work), Jobs.Admin.layer).pipe(Layer.provideMerge(storage))

interface Fault {
  readonly table: "ej_events" | "ej_requirements" | "ej_meters" | "ej_signals" | "ej_triggers"
  readonly action: "insert" | "update" | "delete"
  readonly when?: "new.capacity = 2"
}

type Check<E> = <A>(
  fault: Fault,
  test: Effect.Effect<void, A, Jobs.Client | Jobs.Store | Jobs.Admin>
) => Effect.Effect<void, A | E>

export const suite = <E>(check: Check<E>, meter: "insert" | "update") => {
  it.live("rejects a missing submission event before commit verification", () =>
    check(
      { table: "ej_events", action: "insert" },
      Effect.gen(function* () {
        const submit = Work.submit(1).pipe(
          Jobs.transaction({ verify: () => Effect.die("unexpected verification") })
        )

        expect(yield* Effect.flip(submit)).toMatchObject(failure)
        expect(yield* Stream.runCollect((yield* Jobs.Admin).runs())).toEqual([])
      })
    )
  )

  it.live("rolls back routing when only one of two concurrency requirements is stored", () =>
    check(
      { table: "ej_requirements", action: "insert", when: "new.capacity = 2" },
      Effect.gen(function* () {
        const store = yield* Jobs.Store
        yield* Jobs.transaction(Work.submit(1))
        const [ticket] = yield* store.pendingRoutes([Work], 1)
        assert.isDefined(ticket)

        const policy = yield* Policy.resolve("RequiredWrite@1", {
          concurrency: 1,
          policy: Policy.make("tenant", { concurrency: 2 })
        })

        expect(yield* Effect.flip(store.route(ticket, yield* policy.forInput(1)))).toMatchObject(failure)
        expect(yield* store.pendingRoutes([Work], 1)).toHaveLength(1)
      })
    )
  )

  it.live("does not grant a claim without charging its concurrency meter", () =>
    check(
      { table: "ej_meters", action: meter },
      Effect.gen(function* () {
        const run = yield* Jobs.transaction(Work.submit(1))
        const handler = Work.handle(() => Effect.void, { concurrency: 1 })
        const drain = Jobs.drain().pipe(Effect.provide(Jobs.worker(handler)))
        expect(yield* Effect.flip(drain)).toMatchObject(failure)
        expect(yield* run.status).toMatchObject({ _tag: "Queued", attempt: 0 })
      })
    )
  )

  it.live("rolls back terminal state and its event when the workflow signal is skipped", () =>
    check(
      { table: "ej_signals", action: "insert" },
      Effect.gen(function* () {
        const run = yield* Jobs.transaction(Handle.submit(Work, 1, { key: "step" }, Option.some("token")))
        expect(yield* Effect.flip(run.cancel)).toMatchObject(failure)
        expect(yield* run.status).toMatchObject({ _tag: "Queued", revision: 1 })
        expect(yield* Stream.runCollect((yield* Jobs.Admin).events(run.id))).toHaveLength(1)
      })
    )
  )

  it.live("rolls back an occurrence when the trigger cursor did not advance", () =>
    check(
      { table: "ej_triggers", action: "update" },
      Effect.gen(function* () {
        yield* Trigger.upsert({ id: "due", job: Work, input: 1, every: 10, startsAt: 0 })
        expect(yield* Effect.flip((yield* Jobs.Store).tick([Work], 1))).toMatchObject(failure)
        expect(yield* Stream.runCollect((yield* Jobs.Admin).runs())).toEqual([])
        expect(yield* Trigger.get("due").nextRun).toBe(0)
      }).pipe(Effect.provide(TestClock.layer()))
    )
  )

  it.live("rejects a skipped deletion of a locked trigger", () =>
    check(
      { table: "ej_triggers", action: "delete" },
      Effect.gen(function* () {
        yield* Trigger.upsert({ id: "keep", job: Work, input: 1, every: 10 })
        expect(yield* Effect.flip(Trigger.get("keep").remove)).toMatchObject(failure)
        expect(yield* Trigger.get("keep").nextRun).not.toBeNull()
      })
    )
  )
}
