import { assert, expect, it } from "@effect/vitest"
import * as Array from "effect/Array"
import * as Cause from "effect/Cause"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Layer from "effect/Layer"
import * as Number from "effect/Number"
import * as Ref from "effect/Ref"
import { Job, Jobs } from "../../src/index.ts"
import * as TestJobs from "../../src/TestJobs.ts"

const Work = Job.make("Verify")
const layer = Jobs.client(Work).pipe(Layer.provide(TestJobs.layer))
const lost = new Jobs.StorageError({ operation: "transaction", outcome: "Unknown", reason: "Connection" })

// Inject a missing acknowledgement only after the actual memory owner exits.
const loseResponse = (cause = Cause.fail(lost)) =>
  Effect.updateService(Jobs.Client, (client) => {
    const transaction: (typeof client.storage)["transaction"] = (body, prepared) =>
      client.storage.transaction(body, prepared).pipe(Effect.andThen(Effect.failCause(cause)))

    return {
      ...client,
      storage: {
        ...client.storage,
        transaction
      }
    }
  })

it.effect("allows a parameterized Effect.fn with Jobs.transaction to run as a savepoint", () =>
  Effect.gen(function* () {
    const submit = Effect.fn(function* (key: string) {
      return yield* Work.submit(undefined, { key })
    }, Jobs.transaction)

    const run = yield* Jobs.transaction(submit("nested"))
    expect(yield* run.exists).toBe(true)
  }).pipe(Effect.provide(layer))
)

it.effect("never treats an Effect.fnUntraced argument as a commit verifier", () =>
  Effect.gen(function* () {
    const calls = yield* Ref.make(0)

    const submit = Effect.fnUntraced(function* (input: {
      key: string
      verify: () => Effect.Effect<boolean>
    }) {
      return yield* Work.submit(undefined, { key: input.key })
    }, Jobs.transaction)

    const result = yield* submit({
      key: "plain",
      verify: () => Effect.as(Ref.update(calls, Number.increment), true)
    }).pipe(loseResponse(), Effect.exit)

    expect(yield* Ref.get(calls)).toBe(0)
    assert(Exit.isFailure(result))
    expect(result.cause.reasons).toMatchObject([{ _tag: "Fail", error: lost }])
  }).pipe(Effect.provide(layer))
)

it.effect("uses each evaluation's own provisional value and reads after the owner has closed", () =>
  Effect.gen(function* () {
    const calls = yield* Ref.make(0)

    const verified = Work.submit().pipe(
      Jobs.transaction({
        verify: (run) => Effect.andThen(Ref.update(calls, Number.increment), run.exists)
      }),
      loseResponse()
    )

    const handles = yield* Effect.all([verified, verified], { concurrency: 2 })
    expect(handles[0].id).not.toBe(handles[1].id)
    expect(yield* Ref.get(calls)).toBe(2)

    expect(
      yield* Effect.void.pipe(Jobs.transaction({ verify: () => Effect.succeed(true) }), loseResponse())
    ).toBeUndefined()
  }).pipe(Effect.provide(layer))
)

it.effect("keeps uncertainty when an existing run or absent evidence cannot confirm this write", () =>
  Effect.gen(function* () {
    const submit = Work.submit(undefined, { key: "shared" })
    const first = yield* Jobs.transaction(submit)

    const duplicate = yield* submit.pipe(
      Jobs.transaction({ verify: (run) => Effect.succeed(run.submission === "Inserted") }),
      loseResponse(),
      Effect.flip
    )

    expect(yield* first.exists).toBe(true)
    expect(duplicate).toBe(lost)
    expect(Jobs.isTransientError(lost)).toBe(true)
  }).pipe(Effect.provide(layer))
)

it.effect("retains the original unknown alongside verification failures, defects and interrupts", () =>
  Effect.gen(function* () {
    const defect = new Error("verifier defect")

    const check = (verify: Effect.Effect<boolean, string | Jobs.StorageError>) =>
      Effect.succeed(42).pipe(Jobs.transaction({ verify: () => verify }), loseResponse(), Effect.exit)

    const failed = yield* check(Effect.fail("unavailable"))
    const repeated = yield* check(Effect.fail(lost))
    const died = yield* check(Effect.die(defect))
    const interrupted = yield* check(Effect.interrupt)

    Array.forEach([failed, repeated, died, interrupted], (exit) => {
      assert(Exit.isFailure(exit))
      expect(exit.cause.reasons).toHaveLength(2)

      expect(
        Array.some(exit.cause.reasons, (reason) => Cause.isFailReason(reason) && reason.error === lost)
      ).toBe(true)
    })

    assert(Exit.isFailure(failed))

    expect(
      Array.some(
        failed.cause.reasons,
        (reason) => Cause.isFailReason(reason) && reason.error === "unavailable"
      )
    ).toBe(true)

    expect(Exit.isFailure(died) && Cause.hasDies(died.cause)).toBe(true)
    expect(Exit.hasInterrupts(interrupted)).toBe(true)
  }).pipe(Effect.provide(layer))
)

it.effect("retains the unknown commit when another fiber interrupts verification", () =>
  Effect.gen(function* () {
    const entered = yield* Deferred.make<void>()

    const operation = Work.submit().pipe(
      Jobs.transaction({
        verify: () => Effect.andThen(Deferred.succeed(entered, undefined), Effect.never)
      }),
      loseResponse()
    )

    const fiber = yield* Effect.forkChild(operation)
    yield* Deferred.await(entered)
    yield* Fiber.interrupt(fiber)
    const exit = yield* Fiber.await(fiber)

    assert(Exit.isFailure(exit))
    expect(Cause.hasInterrupts(exit.cause)).toBe(true)

    expect(
      Array.some(exit.cause.reasons, (reason) => Cause.isFailReason(reason) && reason.error === lost)
    ).toBe(true)
  }).pipe(Effect.provide(layer))
)

it.effect("never recovers a failed body, rollback-only frame, or mixed control failure", () =>
  Effect.gen(function* () {
    const calls = yield* Ref.make(0)
    const verify = () => Effect.as(Ref.update(calls, Number.increment), true)
    const failed = yield* Effect.fail(lost).pipe(Jobs.transaction({ verify }), Effect.flip)
    expect(failed).toBe(lost)

    const invalid = Effect.ignore(Work.submit(undefined, { key: "" }))
    const rejected = yield* invalid.pipe(Jobs.transaction({ verify }), Effect.flip)

    expect(rejected).toMatchObject({ reason: "rollback-only" })

    const mixed = yield* Work.submit().pipe(
      Jobs.transaction({ verify }),
      loseResponse(Cause.combine(Cause.fail(lost), Cause.die(new Error("release")))),
      Effect.exit
    )

    expect(Exit.isFailure(mixed) && Cause.hasDies(mixed.cause)).toBe(true)
    expect(yield* Ref.get(calls)).toBe(0)
  }).pipe(Effect.provide(layer))
)
