import { Cause, Clock, Effect, Exit, Fiber, type Scope } from "effect"
import * as Executor from "./Executor.js"
import type * as Job from "./Job.js"
import * as Model from "./Model.js"
import type * as Policy from "./Policy.js"
import type { Service, Ticket } from "./Store.js"

interface Pending {
  readonly ticket: Ticket
  readonly fiber: Fiber.Fiber<Policy.Execution | null>
  readonly timeout: number
  readonly speculative: boolean
}

/** Only decoding may span polls. The pass that observes completion owns the routing write. */
export const make = <R>(
  scope: Scope.Scope,
  storage: Service,
  compiled: ReadonlyMap<string, Job.Compiled<R>>,
  capacity: number,
  poll: number
) => {
  const active = new Map<string, Pending>()
  let skipped: number | undefined
  let previous = 0
  let slice = poll
  let rotateAt = 0n

  const persist = Effect.fnUntraced(function* (ticket: Ticket, result: Exit.Exit<Policy.Execution | null>) {
    if (Exit.isFailure(result) && Cause.hasInterruptsOnly(result.cause)) {
      return
    }

    yield* storage.route(ticket, yield* result)
  })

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

    const result = fiber.pollUnsafe()

    if (result !== undefined) {
      yield* persist(ticket, result)
    } else if (active.size < slots) {
      active.set(ticket.row.id, { ticket, fiber, timeout: handler.settings.timeout, speculative: !due })
    } else {
      if (due) {
        skipped ??= ticket.sequence
      }

      yield* Fiber.interrupt(fiber)
    }
  })

  const flush = Effect.gen(function* () {
    for (const [id, { ticket, fiber }] of active) {
      const result = fiber.pollUnsafe()

      if (result !== undefined) {
        active.delete(id)
        yield* persist(ticket, result)
      }
    }
  })

  // Only a completed route should wake a sleeping worker early. A decoder
  // interrupting itself would otherwise start a fresh SQL poll on every exit.
  // A bounded drain can return as soon as its last decoder stops.
  const wait = (mode: "poll" | "drain") =>
    Effect.raceAllFirst(
      Array.from(active.values(), ({ fiber }) =>
        Effect.flatMap(Fiber.await(fiber), (exit) =>
          mode === "poll" && Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)
            ? Effect.never
            : Effect.void
        )
      )
    )

  // Retire speculative work first, then the oldest due decoder. On repeated
  // sweeps give finite decoders progressively longer uninterrupted turns.
  // A continuous worker can still poll for changes between rotations.
  const rotate = Effect.gen(function* () {
    const next = skipped

    if (next !== undefined && active.size > capacity) {
      const pending = Array.from(active.values())
      const victim = pending.find((entry) => entry.speculative) ?? pending[0]

      if (victim) {
        const now = yield* Clock.monotonicTimeNanos

        if (!victim.speculative && now < rotateAt) {
          return next - 1
        }

        if (next <= previous) {
          slice = Math.min(slice * 2, Math.max(...pending.map((entry) => entry.timeout)))
        }

        previous = next
        rotateAt = now + BigInt(slice) * 1_000_000n
        yield* release(victim.ticket.row.id)
      }
    } else if (active.size <= capacity) {
      previous = 0
      slice = poll
      rotateAt = 0n
    }

    skipped = undefined

    return next === undefined ? undefined : next - 1
  })

  const resume = () => (skipped === undefined ? undefined : skipped - 1)

  return { active, start, reconcile, flush, wait, rotate, resume, slice: () => slice }
}
