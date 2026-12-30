import { assert, expect, it } from "@effect/vitest"
import * as Array from "effect/Array"
import * as Boolean from "effect/Boolean"
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Match from "effect/Match"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import * as TestClock from "effect/testing/TestClock"
import { Job, Jobs, Retry, type Run } from "../../src/index.ts"
import * as TestJobs from "../../src/TestJobs.ts"

const Work = Job.make("Lifecycle", {
  input: Schema.String,
  success: Schema.String,
  error: Schema.Literal("Rejected")
})

const lease = 12
const deadline = 100
const key = "once"

// Generate potentially recoverable failures first so that early successes never hide the budgets.
const Scenario = Schema.Struct({
  attempts: Schema.Literals([1, 2, 3, 4]),
  recoveryAttempts: Schema.Literals([0, 1, 2, 3]),
  delay: Schema.Literals([0, 1, 5]),
  retryAfter: Schema.Literals([0, 3, 7]),
  failures: Schema.Array(Schema.Literals(["Crash", "Transient", "Domain"])).check(
    Schema.isBetweenLength(1, 6)
  ),
  finish: Schema.Literals(["Success", "Defect", "Cancel", "CancelLost", "Expire"])
})

type Scenario = typeof Scenario.Type
type Step = Scenario["failures"][number] | Scenario["finish"]

const services = ({ attempts, recoveryAttempts, delay, retryAfter, failures, finish }: Scenario) =>
  Jobs.worker(
    Work.handle(
      (input) =>
        Effect.gen(function* () {
          const current = yield* Job.Current
          yield* current.progress({ completed: current.attempt, total: failures.length + 1 })

          return yield* Match.value(failures[current.attempt - 1] ?? finish).pipe(
            Match.whenOr("Crash", "CancelLost", () => Effect.interrupt),
            Match.when("Transient", () => Effect.fail(new Job.Transient({ retryAfter }))),
            Match.when("Domain", () => Effect.fail("Rejected" as const)),
            Match.when("Cancel", () => Work.run(current.id).cancel.pipe(Effect.orDie, Effect.as(input))),
            Match.when("Success", () => Effect.succeed(input)),
            Match.whenOr("Defect", "Expire", () => Effect.die("handler defect")),
            Match.exhaustive
          )
        }),
      { retry: Retry.fixed({ attempts, delay }), recoveryAttempts, concurrency: 1 }
    ),
    { lease, capacity: 1 }
  ).pipe(
    Layer.provideMerge(Layer.merge(Jobs.client(Work), Jobs.Admin.layer)),
    Layer.provideMerge(TestJobs.layer)
  )

interface Model {
  readonly now: number
  readonly retries: number
  readonly recoveries: number
  readonly last: Run.Event
  readonly history: ReadonlyArray<Run.Event>
}

const initial = (id: string): Model => {
  const submitted: Run.Event = {
    id,
    name: Work.name,
    version: Work.version,
    cursor: 1,
    at: 0,
    state: "Queued",
    action: "Submitted",
    attempt: 0,
    availableAt: 0,
    progress: null,
    failure: null
  }

  return { now: 0, retries: 0, recoveries: 0, last: submitted, history: [submitted] }
}

const record = (
  model: Model,
  action: Run.Event["action"],
  state: Run.State,
  changes: Partial<Pick<Run.Event, "availableAt" | "failure" | "retry" | "progress">> = {}
): Model => {
  const { id, name, version, cursor, attempt, availableAt, progress } = model.last

  const last: Run.Event = {
    id,
    name,
    version,
    cursor: cursor + 1,
    at: model.now,
    action,
    state,
    attempt: attempt + Number(action === "Claimed"),
    availableAt,
    progress,
    failure: null,
    ...changes
  }

  return { ...model, last, history: [...model.history, last] }
}

const outcome = (before: Model, step: Exclude<Step, "Expire">, plan: Scenario) => {
  const claimed = record(before, "Claimed", "Running")

  const running = record(claimed, "Progress", "Running", {
    progress: { completed: claimed.last.attempt, total: plan.failures.length + 1 }
  })

  return Match.value(step).pipe(
    Match.whenOr("Crash", "CancelLost", () => running),
    Match.when("Success", () => record(running, "Settled", "Succeeded")),
    Match.when("Defect", () => record(running, "Settled", "Defected")),
    Match.when("Cancel", () =>
      record(record(running, "Cancelled", "CancelRequested"), "Settled", "Cancelled")
    ),
    Match.whenOr("Transient", "Domain", (retry) => {
      const retries = running.retries + 1

      const { failure, delay } = Match.value(retry).pipe(
        Match.when("Transient", () => ({
          failure: "Attempts" as const,
          delay: Math.max(plan.delay, plan.retryAfter)
        })),
        Match.when("Domain", () => ({ failure: "Domain" as const, delay: plan.delay })),
        Match.exhaustive
      )

      return Boolean.match(retries >= plan.attempts, {
        onTrue: () => record(running, "Settled", "Failed", { failure }),
        onFalse: () =>
          record({ ...running, retries }, "Settled", "Retrying", {
            retry,
            availableAt: running.now + delay
          })
      })
    }),
    Match.exhaustive
  )
}

class Abort extends Data.TaggedError("Abort")<{ readonly id: string }> {}

const checkpoint = Effect.fnUntraced(function* (model: Model, leaseUntil: number | null = null) {
  const { id, state, cursor, attempt, progress, failure, availableAt, at } = model.last
  const run = Work.run(id)
  const admin = yield* Jobs.Admin

  // Aborting a command and a joined submission must release both keys and discard the events.
  const aborted = yield* Jobs.transaction(
    Effect.gen(function* () {
      const staged = yield* Work.submit("provisional", { key: "staged" })
      expect(staged.submission).toBe("Inserted")
      yield* admin.cancel(id, { key: "rollback", actor: "ops", reason: "test", revision: cursor })

      return yield* new Abort({ id: staged.id })
    })
  ).pipe(Effect.flip)

  assert.ok(aborted instanceof Abort)
  expect(yield* Work.run(aborted.id).exists).toBe(false)
  expect(yield* admin.receipt("rollback")).toBeUndefined()
  const duplicate = yield* Work.submit("first", { key, priority: 10, delay: 500 })
  expect(duplicate).toMatchObject({ id, submission: "Existing" })

  expect(yield* run.status).toMatchObject({
    _tag: state,
    revision: cursor,
    attempt,
    progress,
    failure,
    availableAt,
    leaseUntil,
    updatedAt: at,
    priority: 0,
    deadline,
    retries: model.retries,
    recoveries: model.recoveries
  })
})

const drain = Jobs.drain({ limit: 1 })

const advance = Effect.fnUntraced(function* (model: Model, until: number) {
  yield* TestClock.adjust(until - model.now - 1)
  expect(yield* drain).toMatchObject({ started: 0, recovered: 0, nextWakeUp: until })
  yield* TestClock.adjust(1)

  return { ...model, now: until }
})

const recover = Effect.fnUntraced(function* (after: Model, cancel: boolean, budget: number) {
  const storage = yield* Jobs.Store
  const until = after.now + lease
  yield* checkpoint(after, until)

  return yield* Boolean.match(cancel, {
    onTrue: () =>
      Effect.gen(function* () {
        const requested = record(after, "Cancelled", "CancelRequested")
        yield* Work.run(after.last.id).cancel
        yield* checkpoint(requested, until)
        yield* TestClock.adjust(deadline - after.now)
        expect(yield* storage.recover([Work], 1)).toBe(1)

        return record({ ...requested, now: deadline }, "Expired", "Cancelled")
      }),
    onFalse: () =>
      Effect.gen(function* () {
        const due = yield* advance(after, until)
        expect(yield* storage.recover([Work], 1)).toBe(1)
        const lost = { ...due, recoveries: due.recoveries + 1 }

        return Boolean.match(lost.recoveries > budget, {
          onTrue: () => record(lost, "Recovered", "Failed", { failure: "Recovery" }),
          onFalse: () => record(lost, "Recovered", "Queued", { availableAt: until })
        })
      })
  })
})

const execute = Effect.fnUntraced(function* (model: Model, step: Step, plan: Scenario) {
  const before = yield* Boolean.match(model.last.availableAt > model.now, {
    onTrue: () => advance(model, model.last.availableAt),
    onFalse: () => Effect.succeed(model)
  })

  return yield* Match.value(step).pipe(
    Match.when("Expire", () =>
      Effect.gen(function* () {
        yield* TestClock.adjust(deadline - before.now)
        expect(yield* drain).toMatchObject({ started: 0, recovered: 1 })

        return record({ ...before, now: deadline }, "Expired", "Expired")
      })
    ),
    Match.orElse((action) =>
      Effect.gen(function* () {
        const interrupted = action === "Crash" || action === "CancelLost"
        expect(yield* drain).toMatchObject({ started: 1, settled: Number(!interrupted), recovered: 0 })
        const after = outcome(before, action, plan)

        return yield* Boolean.match(interrupted, {
          onFalse: () => Effect.succeed(after),
          onTrue: () => recover(after, action === "CancelLost", plan.recoveryAttempts)
        })
      })
    )
  )
})

const exercise = Effect.fnUntraced(function* (plan: Scenario) {
  const admin = yield* Jobs.Admin
  const run = yield* Jobs.transaction(Work.submit("first", { key, deadline }))
  expect(run.submission).toBe("Inserted")

  const result = yield* Effect.reduce(
    [...plan.failures, plan.finish],
    () => initial(run.id),
    (model, action) =>
      Boolean.match(model.last.state === "Failed", {
        onTrue: () => Effect.succeed(model),
        onFalse: () => execute(model, action, plan).pipe(Effect.tap((next) => checkpoint(next)))
      })
  )

  const terminal = yield* run.status
  yield* TestClock.adjust(deadline)
  expect(yield* run.cancel).toEqual(terminal)
  expect(yield* Effect.flip(run.pause)).toMatchObject({ _tag: "Conflict", reason: "state" })
  expect(yield* Effect.flip(Work.submit("other", { key }))).toMatchObject({ _tag: "Conflict", reason: "key" })
  expect(yield* drain).toMatchObject({ started: 0, recovered: 0, nextWakeUp: null })
  expect(yield* run.status).toEqual(terminal)
  expect(yield* Stream.runCollect(admin.events(run.id))).toEqual(result.history)
  const cursor = result.last.cursor - 1
  expect(yield* Stream.runCollect(run.eventsAfter(cursor))).toEqual(Array.drop(result.history, cursor))

  yield* Match.value(result.last).pipe(
    Match.when({ state: "Succeeded" }, () => Effect.map(run.await, (value) => expect(value).toBe("first"))),
    Match.when({ failure: "Domain" }, () =>
      Effect.map(Effect.flip(run.await), (error) => expect(error).toBe("Rejected"))
    ),
    Match.orElse(({ state, failure }) =>
      Effect.map(Effect.flip(run.await), (error) => {
        expect(error).toMatchObject({ _tag: "RunFailed", reason: failure ?? state })
      })
    )
  )
})

// oxlint-disable-next-line effecttsgo/process-env -- Vitest needs the run count and timeout synchronously at test registration.
const extended = process.env["EFFECT_JOBS_LIFECYCLE_EXTENDED"] === "1"

it.effect.prop(
  "keeps retries, lease recovery, cancellation and event history consistent across attempts",
  [Scenario],
  ([plan]) => exercise(plan).pipe(Effect.provide(services(plan))),
  Boolean.match(extended, {
    onTrue: () => ({ arbitrary: { runs: 10_000, seed: 717 }, timeout: 300_000 }),
    onFalse: () => ({ arbitrary: { runs: 40, seed: 717 } })
  })
)
