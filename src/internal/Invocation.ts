import { Context, Effect, Option, Scope, Tracer } from "effect"

/** Capture provider dependencies without pinning the installer's scope or trace.
 * A worker owns each operation, even when running inside a long-lived poller.
 * Direct callers can instead lend their own invocation scope. */
export const capture = <R>(lifetime: "caller" | "operation") =>
  Effect.gen(function* () {
    const services = Context.omit(Scope.Scope, Tracer.ParentSpan)(yield* Effect.context<R>())

    return <A, E>(run: () => Effect.Effect<A, E, R>) =>
      Effect.gen(function* () {
        const borrow = lifetime === "caller" && Option.isSome(yield* Effect.serviceOption(Scope.Scope))
        const operation = Effect.suspend(run).pipe(Effect.provide(services))
        const local = borrow ? operation : Effect.scoped(operation)

        // The captured context provides R except for the invocation's scope and trace parent.
        // oxlint-disable-next-line effecttsgo/unsafe-effect-type-assertion -- TypeScript cannot subtract the captured part of a generic context.
        return yield* local as Effect.Effect<A, E>
      })
  })
