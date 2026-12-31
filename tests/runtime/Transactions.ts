import * as Array from "effect/Array"
import * as Boolean from "effect/Boolean"
import * as Cause from "effect/Cause"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as FiberSet from "effect/FiberSet"
import * as Scheduler from "effect/Scheduler"
import * as Stream from "effect/Stream"
import * as Tracer from "effect/Tracer"
import { assert, expect } from "vitest"
import { Jobs } from "../../src/index.ts"

/** Force the ordering that could previously split a domain row from its job. */
export const verify = <E, A, E2>(
  write: Effect.Effect<unknown, E>,
  submit: Effect.Effect<A, Jobs.SubmitError, Jobs.Client>,
  mismatch: Effect.Effect<unknown, E2, Jobs.Client>
) =>
  Effect.gen(function* () {
    const admin = yield* Jobs.Admin
    const rejected = { _tag: "TransactionRequired", reason: "rollback-only" }
    const caught = Jobs.transaction(Effect.andThen(write, Effect.ignore(mismatch)))
    expect(yield* Effect.flip(caught)).toMatchObject(rejected)

    const late = Jobs.transaction(
      Effect.scoped(
        Effect.gen(function* () {
          const launch = yield* FiberSet.makeRuntime()

          const nested = Jobs.transaction(
            Effect.gen(function* () {
              yield* Fiber.join(launch(write))

              return yield* Effect.fail("abort")
            })
          )

          yield* Effect.ignore(nested)
          yield* Effect.ignore(submit)
        })
      )
    )

    expect(yield* Effect.flip(late)).toMatchObject(rejected)

    yield* Effect.forEach(
      [false, true],
      Effect.fnUntraced(function* (defect) {
        const observed = yield* Deferred.make<void>()

        const span: Tracer.Tracer["span"] = (options) => {
          Boolean.match(options.name === "Jobs.submit", {
            onFalse: () => undefined,
            onTrue: () => {
              Deferred.doneUnsafe(observed, Effect.void)

              Boolean.match(defect, {
                onFalse: () => undefined,
                onTrue: () => {
                  // oxlint-disable-next-line effect-jobs/no-throw -- Simulate a synchronous tracer throwing during span construction.
                  throw new Error("span construction failed")
                }
              })
            }
          })

          return new Tracer.NativeSpan(options)
        }

        const tracer = Tracer.make({
          span
        })

        const interrupted = Jobs.transaction(
          Effect.gen(function* () {
            yield* write

            const traced = submit.pipe(
              Effect.withTracer(tracer),
              Effect.provideService(Scheduler.MaxOpsBeforeYield, 5)
            )

            const child = yield* Effect.forkChild(traced)
            yield* Deferred.await(observed)

            yield* Fiber.interrupt(child).pipe(Effect.when(Effect.succeed(!defect)))

            const exit = yield* Fiber.await(child)

            expect(
              Boolean.match(defect, {
                onTrue: () => Exit.hasDies(exit),
                onFalse: () => Exit.hasInterrupts(exit)
              })
            ).toBe(true)
          })
        )

        expect(yield* Effect.flip(interrupted)).toMatchObject(rejected)
      }),
      { discard: true }
    )

    yield* Effect.forEach(
      ["child", "owner", "timeout", "descendant"] as const,
      Effect.fnUntraced(function* (mode) {
        const entered = yield* Deferred.make<void>()
        const written = yield* Deferred.make<void>()

        const optional = Jobs.transaction(
          Effect.gen(function* () {
            yield* Deferred.succeed(entered, undefined)
            yield* Deferred.await(written)

            yield* Effect.fail("abort optional work").pipe(Effect.when(Effect.succeed(mode !== "timeout")))
          })
        ).pipe(Effect.ignore)

        const sibling = Effect.gen(function* () {
          yield* Deferred.await(entered)

          yield* Boolean.match(mode === "timeout", {
            onTrue: () =>
              Effect.gen(function* () {
                expect((yield* Effect.timeoutOption(submit, 25))._tag).toBe("None")
              }),
            onFalse: () => write
          })

          yield* Deferred.succeed(written, undefined)
        })

        const program = Jobs.transaction(
          Effect.gen(function* () {
            yield* write.pipe(Effect.when(Effect.succeed(mode === "timeout")))

            const branch = Boolean.match(mode === "descendant", {
              onTrue: () => Effect.ignore(Jobs.transaction(optional)),
              onFalse: () => optional
            })

            const [background, foreground] = Boolean.match(mode === "owner", {
              onTrue: () => [sibling, optional] as const,
              onFalse: () => [branch, sibling] as const
            })

            const child = yield* Effect.forkChild(background)
            yield* foreground
            yield* Fiber.join(child)
            yield* Effect.ignore(submit).pipe(Effect.when(Effect.succeed(mode !== "timeout")))
          })
        )

        expect(yield* Effect.flip(program), mode).toMatchObject(rejected)
        expect(yield* Stream.runCollect(admin.runs())).toEqual([])
      }),
      { discard: true }
    )
  })

export const interruptedRollback = <E>(release: Effect.Effect<unknown, E>) =>
  Effect.gen(function* () {
    const entered = yield* Deferred.make<void>()

    const inner = Jobs.transaction(
      release.pipe(Effect.andThen(Deferred.succeed(entered, undefined)), Effect.andThen(Effect.never))
    )

    const outer = Jobs.transaction(
      Effect.gen(function* () {
        const child = yield* Effect.forkChild(inner)
        yield* Deferred.await(entered)
        yield* Fiber.interrupt(child)
        const exit = yield* Fiber.await(child)
        expect(Exit.hasInterrupts(exit)).toBe(true)

        assert(Exit.isFailure(exit))
        expect(Cause.hasDies(exit.cause)).toBe(false)

        expect(
          Array.map(Array.filter(exit.cause.reasons, Cause.isFailReason), (reason) => reason.error)
        ).toMatchObject([{ _tag: "StorageError", operation: "transaction", outcome: "Unknown" }])
      })
    )

    expect(yield* Effect.flip(outer)).toMatchObject({ reason: "rollback-only" })
  })
