import { expect, it } from "@effect/vitest"
import * as Array from "effect/Array"
import * as Boolean from "effect/Boolean"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Match from "effect/Match"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import * as TestClock from "effect/testing/TestClock"
import { Job, Jobs } from "../../src/index.js"
import * as TestJobs from "../../src/TestJobs.js"

const Work = Job.make("Model")

const layer = Layer.mergeAll(
  Jobs.client(Work),
  Jobs.Admin.layer,
  Jobs.worker(Work.handle(() => Effect.void))
).pipe(Layer.provide(TestJobs.layer))

interface Model {
  readonly state: "Queued" | "Scheduled" | "Paused" | "Cancelled" | "Succeeded"
  readonly now: number
  readonly availableAt: number
  readonly actions: ReadonlyArray<string>
}

const eligibleState = (availableAt: number, now: number): Model["state"] =>
  Boolean.match(availableAt > now, { onTrue: () => "Scheduled" as const, onFalse: () => "Queued" as const })

const commands = Schema.Array(
  Schema.Literals(["pause", "resume", "later", "now", "advance", "drain", "cancel"])
).check(Schema.isBetweenLength(5, 24))

it.effect.prop(
  "agrees with a single-run model after each command, including refusals and duplicate delivery",
  [commands],
  ([steps]) =>
    Effect.gen(function* () {
      const admin = yield* Jobs.Admin
      const submit = Work.submit(undefined, { key: "once" })
      const run = yield* submit
      const start = yield* Clock.currentTimeMillis

      const { actions } = yield* Effect.reduce(
        steps,
        (): Model => ({ state: "Queued", now: start, availableAt: start, actions: ["Submitted"] }),
        (model, step) =>
          Effect.gen(function* () {
            const { state, now, availableAt } = model
            const terminal = state === "Cancelled" || state === "Succeeded"

            const record = (state: Model["state"], ...events: ReadonlyArray<string>): Model => ({
              ...model,
              state,
              actions: [...model.actions, ...events]
            })

            const command = <A, E, R>(operation: Effect.Effect<A, E, R>, refused: boolean, next: Model) =>
              Boolean.match(refused, {
                onTrue: () =>
                  Effect.map(Effect.flip(operation), (error) => {
                    expect(error).toMatchObject({ reason: "state" })

                    return model
                  }),
                onFalse: () => Effect.as(operation, next)
              })

            const reschedule = (delay: number) => {
              const at = now + delay

              const target = Boolean.match(state === "Paused", {
                onTrue: () => "Paused" as const,
                onFalse: () => eligibleState(at, now)
              })

              return command(run.reschedule({ delay }), terminal, {
                ...record(target, "Rescheduled"),
                availableAt: at
              })
            }

            const next = yield* Match.value(step).pipe(
              Match.when("pause", () =>
                command(
                  run.pause,
                  terminal,
                  Boolean.match(state === "Paused", {
                    onTrue: () => model,
                    onFalse: () => record("Paused", "Paused")
                  })
                )
              ),
              Match.when("resume", () =>
                command(run.resume, state !== "Paused", record(eligibleState(availableAt, now), "Resumed"))
              ),
              Match.when("cancel", () =>
                Effect.as(
                  run.cancel,
                  Boolean.match(terminal, {
                    onTrue: () => model,
                    onFalse: () => record("Cancelled", "Cancelled")
                  })
                )
              ),
              Match.when("later", () => reschedule(5)),
              Match.when("now", () => reschedule(0)),
              Match.when("advance", () => Effect.as(TestClock.adjust(5), { ...model, now: now + 5 })),
              Match.when("drain", () =>
                Effect.gen(function* () {
                  const ready = !terminal && state !== "Paused" && availableAt <= now
                  const count = Number(ready)
                  expect(yield* Jobs.drain()).toMatchObject({ started: count, settled: count })

                  return Boolean.match(ready, {
                    onTrue: () => record("Succeeded", "Claimed", "Settled"),
                    onFalse: () => model
                  })
                })
              ),
              Match.exhaustive
            )

            expect((yield* submit).id).toBe(run.id)

            expect(yield* run.status).toMatchObject({
              _tag: next.state,
              revision: next.actions.length,
              attempt: Number(next.state === "Succeeded"),
              leaseUntil: null,
              availableAt: next.availableAt
            })

            return next
          })
      )

      const events = yield* Stream.runCollect(admin.events(run.id))
      expect(Array.map(events, (event) => event.action)).toEqual(actions)
      expect(Array.map(events, (event) => event.cursor)).toEqual(Array.map(actions, (_, i) => i + 1))
    }).pipe(Effect.provide(layer)),
  { arbitrary: { runs: 80, seed: 715 } }
)

const competitors = Schema.Array(Schema.Literals(["pause", "cancel", "schedule"])).check(
  Schema.isBetweenLength(2, 8)
)

it.effect.prop(
  "applies one concurrent command per revision and replays every receipt after later changes",
  [competitors, Schema.Int.check(Schema.isBetween({ minimum: 2, maximum: 6 }))],
  ([commands, concurrency]) =>
    Effect.gen(function* () {
      const admin = yield* Jobs.Admin
      const run = yield* Work.submit()

      const changes = Array.map(commands, (action, index) => {
        const audit = { key: `request-${index}`, actor: "ops", reason: "maintenance", revision: 1 }

        return Match.value(action).pipe(
          Match.when("pause", () => admin.pauseRun(run.id, audit)),
          Match.when("cancel", () => admin.cancel(run.id, audit)),
          Match.when("schedule", () => admin.reschedule(run.id, { delay: index + 1 }, audit)),
          Match.exhaustive
        )
      })

      const race = Effect.forEach(changes, Effect.result, { concurrency })
      const outcomes = yield* race
      const winner = yield* run.status
      expect(winner.revision).toBe(2)

      expect(Array.map(Array.filter(outcomes, Result.isSuccess), (outcome) => outcome.success)).toEqual([
        winner
      ])

      Array.forEach(Array.filter(outcomes, Result.isFailure), (refusal) => {
        expect(refusal.failure).toMatchObject({ _tag: "Conflict", reason: "revision" })
      })

      const final = yield* run.cancel
      expect(yield* race).toEqual(outcomes)
      expect(yield* run.status).toEqual(final)
      const receipts = yield* Stream.runCollect(admin.history(run.id))
      expect(receipts).toHaveLength(commands.length)
      expect(Array.filter(receipts, (entry) => entry.outcome === "Applied")).toHaveLength(1)
    }).pipe(Effect.provide(layer)),
  { arbitrary: { runs: 40, seed: 716 } }
)
