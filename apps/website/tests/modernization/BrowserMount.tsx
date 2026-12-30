import * as Effect from "effect/Effect"
import { act, type ReactNode } from "react"
import { createRoot } from "react-dom/client"

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

// The provider owns the browser; this helper owns only this test's React root.
export const mount = Effect.fnUntraced(function* (content: ReactNode) {
  const container = yield* Effect.acquireRelease(
    Effect.sync(() => {
      const element = document.createElement("div")
      document.body.append(element)

      return element
    }),
    (element) => Effect.sync(() => element.remove())
  )

  const root = yield* Effect.acquireRelease(
    Effect.sync(() => createRoot(container)),
    (root) => Effect.promise(() => act<void>(() => root.unmount()))
  )

  yield* Effect.promise(() => act<void>(() => root.render(content)))

  return { container }
})
