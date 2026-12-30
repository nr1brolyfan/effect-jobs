import { expect, it } from "@effect/vitest"
import { Clock, Effect, Layer, Result, Schema, Stream } from "effect"
import { TestClock } from "effect/testing"
import { Job, Jobs } from "../../src/index.js"
import * as TestJobs from "../../src/TestJobs.js"

const Work = Job.make("Model")

const layer = Layer.mergeAll(
  Jobs.client(Work),
  Jobs.Admin.layer,
  Jobs.worker(Work.handle(() => Effect.void))
).pipe(Layer.provide(TestJobs.layer))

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
      let state: "Queued" | "Scheduled" | "Paused" | "Cancelled" | "Succeeded" = "Queued"
      let now = yield* Clock.currentTimeMillis
      let availableAt = now
      const actions = ["Submitted"]

      for (const step of steps) {
        const terminal = state === "Cancelled" || state === "Succeeded"

        switch (step) {
          case "pause":
            if (terminal) {
              expect(yield* Effect.flip(run.pause)).toMatchObject({ reason: "state" })
            } else {
              yield* run.pause

              if (state !== "Paused") {
                state = "Paused"
                actions.push("Paused")
              }
            }

            break
          case "resume":
            if (state === "Paused") {
              yield* run.resume
              state = availableAt > now ? "Scheduled" : "Queued"
              actions.push("Resumed")
            } else {
              expect(yield* Effect.flip(run.resume)).toMatchObject({ reason: "state" })
            }

            break
          case "cancel":
            yield* run.cancel

            if (!terminal) {
              state = "Cancelled"
              actions.push("Cancelled")
            }

            break
          case "later":

          case "now": {
            const delay = step === "later" ? 5 : 0
            const change = run.reschedule({ delay })

            if (terminal) {
              expect(yield* Effect.flip(change)).toMatchObject({ reason: "state" })
            } else {
              yield* change
              availableAt = now + delay

              if (state !== "Paused") {
                state = delay ? "Scheduled" : "Queued"
              }

              actions.push("Rescheduled")
            }

            break
          }

          case "advance":
            yield* TestClock.adjust(5)
            now += 5
            break

          case "drain": {
            const ready = !terminal && state !== "Paused" && availableAt <= now
            const count = ready ? 1 : 0
            expect(yield* Jobs.drain()).toMatchObject({ started: count, settled: count })

            if (ready) {
              state = "Succeeded"
              actions.push("Claimed", "Settled")
            }

            break
          }
        }

        expect((yield* submit).id).toBe(run.id)

        expect(yield* run.status).toMatchObject({
          _tag: state,
          revision: actions.length,
          attempt: state === "Succeeded" ? 1 : 0,
          leaseUntil: null,
          availableAt
        })
      }

      const events = yield* Stream.runCollect(admin.events(run.id))
      expect(events.map((event) => event.action)).toEqual(actions)
      expect(events.map((event) => event.cursor)).toEqual(actions.map((_, i) => i + 1))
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

      const changes = commands.map((action, index) => {
        const audit = { key: `request-${index}`, actor: "ops", reason: "maintenance", revision: 1 }

        switch (action) {
          case "pause":
            return admin.pauseRun(run.id, audit)
          case "cancel":
            return admin.cancel(run.id, audit)
          case "schedule":
            return admin.reschedule(run.id, { delay: index + 1 }, audit)
        }
      })

      const race = Effect.forEach(changes, Effect.result, { concurrency })
      const outcomes = yield* race
      const winner = yield* run.status
      expect(winner.revision).toBe(2)
      expect(outcomes.filter(Result.isSuccess).map((outcome) => outcome.success)).toEqual([winner])

      for (const refusal of outcomes.filter(Result.isFailure)) {
        expect(refusal.failure).toMatchObject({ _tag: "Conflict", reason: "revision" })
      }

      const final = yield* run.cancel
      expect(yield* race).toEqual(outcomes)
      expect(yield* run.status).toEqual(final)
      const receipts = yield* Stream.runCollect(admin.history(run.id))
      expect(receipts).toHaveLength(commands.length)
      expect(receipts.filter((entry) => entry.outcome === "Applied")).toHaveLength(1)
    }).pipe(Effect.provide(layer)),
  { arbitrary: { runs: 40, seed: 716 } }
)
