import { Effect, Fiber, type Scope } from "effect"
import * as Executor from "./Executor.js"
import type * as Job from "./Job.js"
import * as Model from "./Model.js"
import type * as Policy from "./Policy.js"
import type { Service, Ticket } from "./Store.js"

interface Pending {
  readonly ticket: Ticket
  readonly fiber: Fiber.Fiber<Policy.Execution | null>
  readonly timeout: number
}

/** Only decoding may span polls. The pass that observes completion owns the routing write. */
export const make = <R>(
  scope: Scope.Scope,
  storage: Service,
  compiled: ReadonlyMap<string, Job.Compiled<R>>,
  capacity: number
) => {
  const active = new Map<string, Pending>()
  let skipped: number | undefined

  const release = Effect.fnUntraced(function* (id: string) {
    const current = active.get(id)

    if (current) {
      active.delete(id)
      yield* Fiber.interrupt(current.fiber)
    }
  })

  // Drop cancelled, rescheduled and remotely routed inputs as soon as the
  // insertion-order scan revisits their range.
  const reconcile = Effect.fnUntraced(function* (page: ReadonlyArray<Ticket>, after: number, more: boolean) {
    const end = more ? page.at(-1)?.sequence : undefined

    for (const [id, { ticket }] of active) {
      if (
        ticket.sequence > after &&
        (end === undefined || ticket.sequence <= end) &&
        !page.some(({ row }) => row.id === id && row.revision === ticket.row.revision)
      ) {
        yield* release(id)
      }
    }
  })

  const start = Effect.fnUntraced(function* (ticket: Ticket, now: number) {
    const handler = compiled.get(Model.identity(ticket.row))

    if (!handler || active.has(ticket.row.id)) {
      return
    }

    // Start through the first suspension even when other decoders are stuck.
    // Reserve a slot for independent due work, including at capacity one.
    const due = Model.ready(ticket.row.state) && ticket.row.availableAt <= now
    const slots = due ? capacity + 1 : capacity
    const fiber = yield* Effect.forkIn(Executor.decode(handler, ticket), scope, { startImmediately: true })

    if (fiber.pollUnsafe() !== undefined) {
      yield* storage.route(ticket, yield* Fiber.join(fiber))
    } else if (active.size < slots) {
      active.set(ticket.row.id, { ticket, fiber, timeout: handler.settings.timeout })
    } else {
      if (due) {
        skipped ??= ticket.sequence
      }

      yield* Fiber.interrupt(fiber)
    }
  })

  const flush = Effect.gen(function* () {
    for (const [id, { ticket, fiber }] of active) {
      if (fiber.pollUnsafe() !== undefined) {
        active.delete(id)
        yield* storage.route(ticket, yield* Fiber.join(fiber))
      }
    }
  })

  const wait = () => Effect.raceAllFirst(Array.from(active.values(), ({ fiber }) => Fiber.await(fiber)))

  // Rotate only the extra slot. Normal decoders can span many polls, even
  // under contention. Resume before the first suspended input we skipped.
  const rotate = Effect.gen(function* () {
    const next = skipped
    skipped = undefined

    if (next !== undefined && active.size > capacity) {
      const last = Array.from(active.keys()).at(-1)

      if (last !== undefined) {
        yield* release(last)
      }
    }

    return next === undefined ? undefined : next - 1
  })

  const resume = () => (skipped === undefined ? undefined : skipped - 1)

  return { active, start, reconcile, flush, wait, rotate, resume }
}
