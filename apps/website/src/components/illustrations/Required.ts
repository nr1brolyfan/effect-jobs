import * as Option from "effect/Option"

/** A missing authored frame or DOM node indicates an inconsistent illustration. */
export function required<T>(value: T | null | undefined, name: string): T {
  return Option.getOrElse(Option.fromNullishOr(value), () => {
    // oxlint-disable-next-line effect-jobs/no-throw -- React render errors must reach the nearest error boundary synchronously.
    throw new Error(`Missing illustration ${name}`)
  })
}
