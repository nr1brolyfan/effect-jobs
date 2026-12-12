import { Effect, Exit, References, Schema } from "effect"

const isDecision = Schema.is(
  Schema.Struct({
    _tag: Schema.Literals(["Committed", "Rejected", "OutcomeUnknown"])
  })
)

/** Export only the application decision, never the command, error or Cause. */
export const operationSpan =
  (name: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const annotations = yield* References.TracerSpanAnnotations
        const links = yield* References.TracerSpanLinks
        let exit!: Exit.Exit<A, E>

        yield* restore(effect).pipe(
          Effect.provideService(References.TracerSpanAnnotations, annotations),
          Effect.provideService(References.TracerSpanLinks, links),
          Effect.exit,
          Effect.flatMap((result) => {
            exit = result

            const outcome = Exit.isFailure(result)
              ? "failure"
              : isDecision(result.value)
                ? result.value._tag
                : "success"

            return Effect.annotateCurrentSpan("playground.outcome", outcome)
          }),
          Effect.withSpan(name),
          Effect.provideService(References.TracerSpanAnnotations, {}),
          Effect.provideService(References.TracerSpanLinks, [])
        )

        return yield* exit
      })
    )
