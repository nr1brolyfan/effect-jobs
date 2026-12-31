import * as Array from "effect/Array"
import * as Boolean from "effect/Boolean"
import * as Effect from "effect/Effect"
import * as MutableRef from "effect/MutableRef"
import * as Option from "effect/Option"
import type { Service, Ticket } from "./Store.ts"
import * as Telemetry from "./Telemetry.ts"

// Keep only revision keys of open pages. A route does not increment revision,
// so routing and claiming must have independent sets.
const make = () => ({
  active: new Set<string>(),
  pages: new Set<Set<string>>()
})

const stores = new WeakMap<Service, { route: ReturnType<typeof make>; claim: ReturnType<typeof make> }>()

const key = ({ row }: Ticket) => `${row.id}:${row.revision}`

type Attempt = <E, R>(ticket: Ticket, work: Effect.Effect<void, E, R>) => Effect.Effect<void, E, R>

export const forStore = (store: Service) => {
  const shared = Option.getOrElse(Option.fromUndefinedOr(stores.get(store)), () => {
    const state = { route: make(), claim: make() }
    stores.set(store, state)

    return state
  })

  return <E, R>(
    phase: keyof typeof shared,
    tickets: ReadonlyArray<Ticket>,
    use: (attempt: Attempt) => Effect.Effect<void, E, R>
  ) => {
    const { active, pages } = shared[phase]

    return Effect.acquireUseRelease(
      Effect.sync(() => {
        const page = new Set(Array.filter(Array.map(tickets, key), (id) => !active.has(id)))
        pages.add(page)

        return { page, skipped: MutableRef.make(0) }
      }),
      ({ page, skipped }) =>
        use((ticket, work) => {
          const id = key(ticket)

          // Take one ticket only after acquiring capacity. Invalidate
          // queued copies even if this call finishes before their turn.
          return Effect.acquireUseRelease(
            Effect.sync(() =>
              Boolean.match(page.has(id), {
                onFalse: () => {
                  MutableRef.increment(skipped)

                  return false
                },
                onTrue: () => {
                  active.add(id)
                  pages.forEach((other) => other.delete(id))

                  return true
                }
              })
            ),
            (taken) => Boolean.match(taken, { onTrue: () => work, onFalse: () => Effect.void }),
            (taken) =>
              Boolean.match(taken, {
                onTrue: () => Effect.sync(() => active.delete(id)),
                onFalse: () => Effect.void
              })
          )
        }),
      ({ page, skipped }) => {
        pages.delete(page)

        return Telemetry.skipped(phase, MutableRef.get(skipped))
      }
    )
  }
}
