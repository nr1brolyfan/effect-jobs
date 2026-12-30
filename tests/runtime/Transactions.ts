import { Cause, Deferred, Effect, Exit, Fiber, FiberSet, Scheduler, Stream, Tracer } from "effect"
import { expect } from "vitest"
import { Jobs } from "../../src/index.js"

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

    for (const defect of [false, true]) {
      const observed = yield* Deferred.make<void>()

      const tracer = Tracer.make({
        span(options) {
          if (options.name === "Jobs.submit") {
            Deferred.doneUnsafe(observed, Effect.void)

            if (defect) {
              throw new Error("span construction failed")
            }
          }

          return new Tracer.NativeSpan(options)
        }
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

          if (!defect) {
            yield* Fiber.interrupt(child)
          }

          const exit = yield* Fiber.await(child)
          expect(defect ? Exit.hasDies(exit) : Exit.hasInterrupts(exit)).toBe(true)
        })
      )

      expect(yield* Effect.flip(interrupted)).toMatchObject(rejected)
    }

    for (const mode of ["child", "owner", "timeout", "descendant"] as const) {
      const entered = yield* Deferred.make<void>()
      const written = yield* Deferred.make<void>()

      const optional = Jobs.transaction(
        Effect.gen(function* () {
          yield* Deferred.succeed(entered, undefined)
          yield* Deferred.await(written)

          if (mode !== "timeout") {
            return yield* Effect.fail("abort optional work")
          }
        })
      ).pipe(Effect.ignore)

      const sibling = Effect.gen(function* () {
        yield* Deferred.await(entered)

        if (mode === "timeout") {
          expect((yield* Effect.timeoutOption(submit, 25))._tag).toBe("None")
        } else {
          yield* write
        }

        yield* Deferred.succeed(written, undefined)
      })

      const program = Jobs.transaction(
        Effect.gen(function* () {
          if (mode === "owner") {
            const child = yield* Effect.forkChild(sibling)
            yield* optional
            yield* Fiber.join(child)
          } else {
            if (mode === "timeout") {
              yield* write
            }

            const branch = mode === "descendant" ? Effect.ignore(Jobs.transaction(optional)) : optional
            const child = yield* Effect.forkChild(branch)
            yield* sibling
            yield* Fiber.join(child)
          }

          if (mode !== "timeout") {
            yield* Effect.ignore(submit)
          }
        })
      )

      expect(yield* Effect.flip(program), mode).toMatchObject(rejected)
      expect(yield* Stream.runCollect(admin.runs())).toEqual([])
    }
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

        if (Exit.isFailure(exit)) {
          expect(Cause.hasDies(exit.cause)).toBe(false)

          expect(exit.cause.reasons.filter(Cause.isFailReason).map((reason) => reason.error)).toMatchObject([
            { _tag: "StorageError", operation: "transaction", outcome: "Unknown" }
          ])
        }
      })
    )

    expect(yield* Effect.flip(outer)).toMatchObject({ reason: "rollback-only" })
  })
