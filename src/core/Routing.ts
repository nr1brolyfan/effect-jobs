import * as Array from "effect/Array"
import * as Boolean from "effect/Boolean"
import * as Cause from "effect/Cause"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as MutableRef from "effect/MutableRef"
import * as Num from "effect/Number"
import * as Option from "effect/Option"
import type * as Scope from "effect/Scope"
import * as Executor from "./Executor.ts"
import type * as Job from "./Job.ts"
import * as Model from "./Model.ts"
import type { Service, Ticket } from "./Store.ts"

type Decoded = Effect.Success<ReturnType<typeof Executor.decode>>

interface Pending {
  readonly ticket: Ticket
  readonly fiber: Fiber.Fiber<Decoded>
  readonly timeout: number
  readonly speculative: boolean
}

const interrupted = (exit: Exit.Exit<Decoded>) => Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)

/** Only decoding may span polls. The pass that observes completion owns the routing write. */
export const make = <R>(
  scope: Scope.Scope,
  storage: Service,
  compiled: ReadonlyMap<string, Job.Compiled<R>>,
  capacity: number,
  poll: number
) => {
  const active = new Map<string, Pending>()
  const skipped = MutableRef.make(Option.none<number>())
  const initial = { previous: 0, slice: poll, rotateAt: 0n }
  const rotation = MutableRef.make(initial)

  const persist = (ticket: Ticket, result: Exit.Exit<Decoded>) =>
    Boolean.match(interrupted(result), {
      onTrue: () => Effect.void,
      onFalse: () => Effect.flatMap(result, (execution) => storage.route(ticket, execution))
    })

  const release = Effect.fnUntraced(function* (id: string) {
    yield* Option.match(Option.fromNullishOr(active.get(id)), {
      onNone: () => Effect.void,
      onSome: (current) => {
        active.delete(id)

        return Fiber.interrupt(current.fiber)
      }
    })
  })

  // Drop cancelled, rescheduled and remotely routed inputs as soon as the
  // insertion-order scan revisits their range.
  const reconcile = Effect.fnUntraced(function* (page: ReadonlyArray<Ticket>, after: number, more: boolean) {
    const end = Option.filter(Array.last(page), () => more)

    yield* Effect.forEach(
      active,
      ([id, { ticket }]) =>
        Effect.when(
          release(id),
          Effect.succeed<boolean>(
            ticket.sequence > after &&
              Option.match(end, { onNone: () => true, onSome: (last) => ticket.sequence <= last.sequence }) &&
              !Array.some(page, ({ row }) => row.id === id && row.revision === ticket.row.revision)
          )
        ),
      { discard: true, concurrency: 1 }
    )
  })

  const start = Effect.fnUntraced(function* (ticket: Ticket, now: number) {
    const handler = Option.fromNullishOr(compiled.get(Model.identity(ticket.row))).pipe(
      Option.filter(() => !active.has(ticket.row.id))
    )

    yield* Option.match(handler, {
      onNone: () => Effect.void,
      onSome: Effect.fnUntraced(function* (handler) {
        // Start through the first suspension even when other decoders are stuck.
        // Reserve a slot for independent due work, including at capacity one.
        const due = Model.ready(ticket.row.state) && ticket.row.availableAt <= now
        const slots = capacity + Number(due)

        const fiber = yield* Effect.forkIn(Executor.decode(handler, ticket), scope, {
          startImmediately: true
        })

        yield* Option.match(Option.fromNullishOr(fiber.pollUnsafe()), {
          onSome: (result) => persist(ticket, result),
          onNone: () =>
            Boolean.match(active.size < slots, {
              onTrue: () => {
                active.set(ticket.row.id, {
                  ticket,
                  fiber,
                  timeout: handler.settings.timeout,
                  speculative: !due
                })

                return Effect.void
              },
              onFalse: () => {
                MutableRef.update(skipped, (current) =>
                  Option.orElse(current, () => Option.filter(Option.some(ticket.sequence), () => due))
                )

                return Fiber.interrupt(fiber)
              }
            })
        })
      })
    })
  })

  const flush = Effect.forEach(
    active,
    ([id, { ticket, fiber }]) =>
      Option.match(Option.fromNullishOr(fiber.pollUnsafe()), {
        onNone: () => Effect.void,
        onSome: (result) => {
          active.delete(id)

          return persist(ticket, result)
        }
      }),
    { discard: true, concurrency: 1 }
  )

  // Only a completed route should wake a sleeping worker early. A decoder
  // interrupting itself would otherwise start a fresh SQL poll on every exit.
  // A bounded drain can return as soon as its last decoder stops.
  const wait = (mode: "poll" | "drain") =>
    Effect.raceAllFirst(
      Array.map(Array.fromIterable(active.values()), ({ fiber }) =>
        Effect.flatMap(Fiber.await(fiber), (exit) =>
          Boolean.match(mode === "poll" && interrupted(exit), {
            onTrue: () => Effect.never,
            onFalse: () => Effect.void
          })
        )
      )
    )

  const resume = () => MutableRef.get(skipped).pipe(Option.map(Num.decrement), Option.getOrUndefined)

  // Retire speculative work first, then the oldest due decoder. On repeated
  // sweeps give finite decoders progressively longer uninterrupted turns.
  // A continuous worker can still poll for changes between rotations.
  const candidate = () =>
    Option.gen(function* () {
      const next = yield* Option.filter(MutableRef.get(skipped), () => active.size > capacity)
      const pending = Array.fromIterable(active.values())

      const victim = yield* Array.findFirst(pending, (entry) => entry.speculative).pipe(
        Option.orElse(() => Array.head(pending))
      )

      return { next, pending, victim }
    })

  const rotate = Effect.gen(function* () {
    const cursor = resume()

    const complete = () => {
      MutableRef.set(skipped, Option.none())

      return cursor
    }

    return yield* Option.match(candidate(), {
      onNone: () => {
        MutableRef.update(rotation, (current) =>
          Boolean.match(active.size <= capacity, {
            onTrue: () => initial,
            onFalse: () => current
          })
        )

        return Effect.succeed(complete())
      },
      onSome: Effect.fnUntraced(function* ({ next, pending, victim }) {
        const now = yield* Clock.monotonicTimeNanos
        const current = MutableRef.get(rotation)

        return yield* Boolean.match(!victim.speculative && now < current.rotateAt, {
          onTrue: () => Effect.succeed(cursor),
          onFalse: () => {
            const slice = Boolean.match(next <= current.previous, {
              onTrue: () =>
                Math.min(
                  current.slice * 2,
                  Array.reduce(pending, victim.timeout, (max, entry) => Math.max(max, entry.timeout))
                ),
              onFalse: () => current.slice
            })

            MutableRef.set(rotation, { previous: next, slice, rotateAt: now + BigInt(slice) * 1_000_000n })

            return Effect.map(release(victim.ticket.row.id), complete)
          }
        })
      })
    })
  })

  const slice = () => MutableRef.get(rotation).slice

  return {
    active,
    start,
    reconcile,
    flush,
    wait,
    rotate,
    resume,
    slice
  }
}
