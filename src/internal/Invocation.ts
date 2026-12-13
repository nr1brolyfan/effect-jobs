import { Context, Effect, Option, Scope, Tracer } from "effect"

/** Capture provider dependencies without pinning the installer's scope or trace.
 * A worker owns each operation, even when running inside a long-lived poller.
 * Direct callers can instead lend their own invocation scope. */
export const capture = <R>(lifetime: "caller" | "operation") =>
  Effect.gen(function* () {
    const installed = yield* Effect.context<R>()
    const hadParent = Option.isSome(Context.getOption(installed, Tracer.ParentSpan))
    const services = installed.pipe(Context.omit(Scope.Scope, Tracer.ParentSpan))

    return <A, E>(run: () => Effect.Effect<A, E, R>) =>
      Effect.gen(function* () {
        const borrow = lifetime === "caller" && Option.isSome(yield* Effect.serviceOption(Scope.Scope))
        const operation = Effect.suspend(run).pipe(Effect.provide(services))
        const scoped = borrow ? operation : Effect.scoped(operation)

        // An adapter may require ParentSpan explicitly. Supply a non-propagating
        // placeholder only when that service would otherwise be lost.
        const local =
          hadParent && Option.isNone(yield* Effect.serviceOption(Tracer.ParentSpan))
            ? scoped.pipe(
                Effect.provideServiceEffect(
                  Tracer.ParentSpan,
                  Effect.makeSpan("effect-jobs.invocation", { root: true }).pipe(
                    Effect.withTracerEnabled(false)
                  )
                )
              )
            : scoped

        // The captured context provides R except for the invocation's scope and trace parent.
        // oxlint-disable-next-line effecttsgo/unsafe-effect-type-assertion -- TypeScript cannot subtract the captured part of a generic context.
        return yield* local as Effect.Effect<A, E>
      })
  })
