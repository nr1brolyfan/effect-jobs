import * as Arr from "effect/Array"
import * as Match from "effect/Match"

export const classes = (...names: ReadonlyArray<string | undefined>) =>
  Arr.join(
    Arr.filter(names, (name): name is string => !!name),
    " "
  )

export const stateClasses = <State>(
  base: string | undefined,
  className: string | ((state: State) => string | undefined) | undefined,
  state: State
) =>
  classes(
    base,
    Match.value(className).pipe(
      Match.when(
        (name: typeof className): name is (state: State) => string | undefined => typeof name === "function",
        (name) => name(state)
      ),
      Match.orElse((name) => name)
    )
  )
