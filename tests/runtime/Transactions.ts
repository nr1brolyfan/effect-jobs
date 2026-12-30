import { Deferred, Effect, Fiber, Stream } from "effect"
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
