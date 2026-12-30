import { pipe } from "effect"
import * as Array from "effect/Array"
import * as Boolean from "effect/Boolean"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Function from "effect/Function"
import * as Iterable from "effect/Iterable"
import * as MutableRef from "effect/MutableRef"
import * as Option from "effect/Option"
import * as Order from "effect/Order"
import * as Schema from "effect/Schema"
import * as Semaphore from "effect/Semaphore"
import * as String from "effect/String"
import type { Sample } from "../core/Diagnostics.ts"
import { TransactionRequired } from "../core/Errors.ts"
import * as Model from "../core/Model.ts"
import type * as Operation from "../core/Operation.ts"
import type * as Schedule from "../core/Schedule.ts"
import type { Notification } from "../core/Store.ts"
import * as Client from "./Client.ts"
import * as Queries from "./Queries.ts"

interface Database {
  readonly sequence: MutableRef.MutableRef<number>
  readonly entries: Map<string, Queries.Entry>
  readonly events: Map<string, ReadonlyArray<Model.Event>>
  readonly paused: Set<string>
  readonly meters: Map<string, Queries.Meter>
  readonly triggers: Map<string, Schedule.Record>
  readonly notifications: Map<string, Notification>
  readonly operations: Map<string, Operation.Receipt | null>
}

interface Session {
  readonly owner: object
  readonly open: MutableRef.MutableRef<boolean>
  readonly data: MutableRef.MutableRef<Database>
  readonly children: Semaphore.Semaphore
}

class Active extends Context.Service<Active, Session>()("effect-jobs/memory/Active") {}

// Rows are immutable. Use a new index per transaction and publish the snapshot only on success.
const copy = (data?: Database): Database => ({
  sequence: MutableRef.make(
    Option.match(Option.fromUndefinedOr(data), { onNone: () => 0, onSome: (d) => MutableRef.get(d.sequence) })
  ),
  entries: new Map(data?.entries),
  events: new Map(data?.events),
  paused: new Set(data?.paused),
  meters: new Map(data?.meters),
  triggers: new Map(data?.triggers),
  notifications: new Map(data?.notifications),
  operations: new Map(data?.operations)
})

const same = (left: Model.Reference, right: Model.Reference) =>
  left.name === right.name && left.version === right.version

const duplicate = (row: Model.Row, existing: Model.Row) =>
  row.id === existing.id ||
  (row.key !== null && row.key === existing.key && same(row, existing)) ||
  (row.parentId !== null && row.parentId === existing.parentId && row.position === existing.position)

const accepts = (jobs: Queries.Jobs, job: Model.Reference) => Array.some(jobs, (entry) => same(entry, job))

// A serial successor does not occupy FIFO while its predecessor waits on
// children. Different families may need one another's keys.
const blockers = (data: Database, jobs: Queries.Jobs) => {
  const waiting = new Map<string, number>()
  const serial = new Map<string, number>()
  const fifo = new Map<string, number>()
  const unrouted = new Map<string, number>()

  const remember = (index: Map<string, number>, key: string | null, sequence: number) => {
    Option.match(Option.fromNullishOr(key), {
      onNone: () => undefined,
      onSome: (id) => {
        index.set(id, Math.min(index.get(id) ?? Infinity, sequence))
      }
    })
  }

  const active = () => Iterable.filter(data.entries.values(), (entry) => !Model.terminal(entry.row.state))

  Iterable.forEach(active(), ({ row, sequence }) => {
    remember(serial, row.triggerId, sequence)

    Option.fromNullishOr(row.parentId).pipe(
      Option.flatMap((id) => Option.fromUndefinedOr(data.entries.get(id))),
      Option.filter((parent) => !Model.terminal(parent.row.state)),
      Option.match({
        onNone: () => undefined,
        onSome: (parent) => remember(waiting, parent.row.triggerId, parent.sequence)
      })
    )
  })

  const occupying = Iterable.filter(
    active(),
    ({ row, sequence }) =>
      !(
        row.details.serialTrigger &&
        row.triggerId !== null &&
        (waiting.get(row.triggerId) ?? Infinity) < sequence
      )
  )

  const policy = Iterable.reduce(occupying, Infinity, (first, { row, sequence }) => {
    remember(fifo, row.fifoKey, sequence)

    return Boolean.match(row.routed, {
      onTrue: () => first,
      onFalse: () => {
        remember(unrouted, Model.identity(row), sequence)

        return Boolean.match(accepts(jobs, row), {
          onTrue: () => Math.min(first, sequence),
          onFalse: () => first
        })
      }
    })
  })

  return ({ row, sequence }: Queries.Entry) =>
    (row.details.serialTrigger &&
      row.triggerId !== null &&
      (serial.get(row.triggerId) ?? Infinity) < sequence) ||
    (row.fifoKey !== null &&
      ((fifo.get(row.fifoKey) ?? Infinity) < sequence ||
        (unrouted.get(Model.identity(row)) ?? Infinity) < sequence ||
        (String.startsWith(row.fifoKey, "policy:") && policy < sequence)))
}

// Cache only within this synchronous query, since writes change eligibility.
const claims = (data: Database, jobs: Queries.Jobs) => {
  const blocked = Function.memoize((snapshot: Database) => blockers(snapshot, jobs))

  const canClaim = (entry: Queries.Entry) => {
    const { row } = entry

    const parent = Option.fromNullishOr(row.parentId).pipe(
      Option.map((id) => data.entries.get(id)?.row),
      Option.getOrUndefined
    )

    const triggerId = row.triggerId ?? parent?.triggerId

    return (
      !data.paused.has(row.queue) &&
      (row.parentId === null || parent?.state === "WaitingForChildren") &&
      !(triggerId && data.triggers.get(triggerId)?.cancelAfter) &&
      !((row.fifoKey !== null || row.details.serialTrigger) && blocked(data)(entry))
    )
  }

  const enabled = (entry: Queries.Entry) =>
    !Array.some(entry.row.details.execution?.rules ?? [], (rule) => {
      const meter = rule.algorithm === "concurrency" && data.meters.get(rule.id)

      return !!meter && meter.algorithm === "concurrency" && meter.used >= rule.limit
    }) && canClaim(entry)

  return { canClaim, enabled }
}

const earlier = (next: number | null, at: number | null) =>
  Boolean.match(at !== null && (next === null || at < next), { onTrue: () => at, onFalse: () => next })

const wakeUp = (data: Database, jobs: Queries.Jobs) => {
  const { enabled } = claims(data, jobs)

  const entries = Iterable.filter(
    data.entries.values(),
    ({ row }) => accepts(jobs, row) && !Model.terminal(row.state)
  )

  const next = Iterable.reduce<Queries.Entry, number | null>(entries, null, (next, entry) => {
    const { row } = entry

    const deadline = Boolean.match(!!row.details.family?.stopping, {
      onTrue: () => null,
      onFalse: () => row.deadline
    })

    const available = Boolean.match(row.routed, {
      onFalse: () => row.createdAt,
      onTrue: () =>
        Boolean.match(Model.ready(row.state) && enabled(entry), {
          onTrue: () => row.availableAt,
          onFalse: () => null
        })
    })

    return earlier(earlier(earlier(next, deadline), row.leaseUntil), available)
  })

  return Iterable.reduce(
    Iterable.filter(
      data.triggers.values(),
      (record) => !record.paused && accepts(jobs, record.definition.job)
    ),
    next,
    (next, record) => earlier(next, record.due)
  )
}

export const make = Effect.sync(() => {
  const committed = MutableRef.make(copy())
  const owner = {}
  const lock = Semaphore.makeUnsafe(1)
  const valid = (session: Session) => session.owner === owner && MutableRef.get(session.open)

  const current = Effect.flatMap(
    Effect.serviceOption(Active),
    Option.match({
      onNone: () => Effect.undefined,
      onSome: (session: Session) =>
        Boolean.match(valid(session), {
          onTrue: () => Effect.succeed(session),
          onFalse: () =>
            Effect.fail(
              new TransactionRequired({
                reason: Boolean.match(MutableRef.get(session.open), {
                  onTrue: () => "active" as const,
                  onFalse: () => "ended" as const
                })
              })
            )
        })
    })
  )

  const begin: Client.Transaction = Effect.fnUntraced(function* <A, E, R>(body: Effect.Effect<A, E, R>) {
    const parent = yield* current

    return yield* (parent?.children ?? lock).withPermit(
      Effect.gen(function* () {
        const withParent = <A>(f: () => A) =>
          Effect.suspend(() =>
            Boolean.match(parent !== undefined && !MutableRef.get(parent.open), {
              onTrue: () => Effect.fail(new TransactionRequired({ reason: "ended" })),
              onFalse: () => Effect.succeed(f())
            })
          )

        const target = parent?.data ?? committed

        const session: Session = yield* withParent(() => ({
          owner,
          open: MutableRef.make(true),
          data: MutableRef.make(copy(MutableRef.get(target))),
          children: Semaphore.makeUnsafe(1)
        }))

        const value = yield* Effect.provideService(body, Active, session).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              MutableRef.set(session.open, false)
            })
          )
        )

        return yield* withParent(() => {
          MutableRef.set(target, MutableRef.get(session.data))

          return value
        })
      })
    )
  })

  const client = Client.make({ identity: owner, defaultMode: "standalone", current, begin })

  const query = <A>(f: (data: Database) => A): Queries.Query<A> =>
    Effect.flatMap(Effect.serviceOption(Active), (session) => {
      const active = Option.getOrUndefined(session)

      return Boolean.match(active !== undefined && !valid(active), {
        onTrue: () => Effect.fail(Queries.writeError()),
        onFalse: () => Effect.succeed(structuredClone(f(MutableRef.get(active?.data ?? committed))))
      })
    })

  const exists: Queries.Service["exists"] = (address) =>
    query((data) => {
      const entry = data.entries.get(address.id)

      return entry !== undefined && Model.identity(entry.row) === Model.identity(address)
    })

  const sample: Queries.Service["sample"] = (after, limit, queue) =>
    query((data) =>
      pipe(
        data.entries.values(),
        Iterable.filter(
          ({ sequence, row }) =>
            sequence > after &&
            (queue === undefined || queue === row.queue) &&
            (!Model.terminal(row.state) || data.notifications.has(row.id))
        ),
        Iterable.take(limit),
        Array.fromIterable,
        Array.map(({ sequence, row }): Sample => ({
          sequence,
          name: row.name,
          version: row.version,
          state: row.state,
          availableAt: row.availableAt,
          leaseUntil: row.leaseUntil,
          deadline: row.deadline,
          pausedQueue: Boolean.match(data.paused.has(row.queue), {
            onTrue: () => row.queue,
            onFalse: () => null
          }),
          signal: Boolean.match(data.notifications.has(row.id), {
            onTrue: () => row.id,
            onFalse: () => null
          })
        }))
      )
    )

  const find: Queries.Service["find"] = (search) =>
    query((data) => {
      const { enabled } = claims(data, search.jobs ?? [])

      const order: Order.Order<Queries.Entry> = Boolean.match(search.due === undefined, {
        onTrue: () => (a: Queries.Entry, b: Queries.Entry) => Order.Number(a.sequence, b.sequence),
        onFalse: () => (a: Queries.Entry, b: Queries.Entry) => Order.Number(Queries.order(a, b), 0)
      })

      return pipe(
        data.entries.values(),
        Array.filter(
          (entry) =>
            Queries.matches(entry, search) &&
            (search.due === undefined || enabled(entry)) &&
            (search.purge === undefined || !data.notifications.has(entry.row.id))
        ),
        Array.sort(order),
        Array.take(search.limit)
      )
    })

  const canClaim: Queries.Service["canClaim"] = (id, jobs) =>
    query((data) => {
      const entry = data.entries.get(id)

      return entry !== undefined && claims(data, jobs).canClaim(entry)
    })

  const insert: Queries.Service["insert"] = (row, input) =>
    query((data) =>
      Boolean.match(
        Iterable.some(data.entries.values(), (existing) => duplicate(row, existing.row)),
        {
          onTrue: () => false,
          onFalse: () => {
            data.entries.set(
              row.id,
              structuredClone({ sequence: MutableRef.incrementAndGet(data.sequence), row, input })
            )

            return true
          }
        }
      )
    )

  const update: Queries.Service["update"] = (previous, row, fence) =>
    query((data) => {
      return Option.fromUndefinedOr(data.entries.get(row.id)).pipe(
        Option.filter(
          ({ row: current }) =>
            current.revision === previous.revision &&
            current.state === previous.state &&
            (!fence ||
              (current.details.generation === previous.details.generation &&
                current.details.worker === previous.details.worker))
        ),
        Option.match({
          onNone: () => false,
          onSome: (entry) => {
            data.entries.set(row.id, { ...entry, row: structuredClone(row) })

            return true
          }
        })
      )
    })

  const members: Queries.Service["members"] = (parentId) =>
    query((data) =>
      pipe(
        data.entries.values(),
        Array.filter((entry) => entry.row.parentId === parentId),
        Array.map((entry) => ({
          id: entry.row.id,
          state: entry.row.state,
          position: entry.row.position,
          cleanupAt: entry.row.cleanupAt
        }))
      )
    ).pipe(
      Effect.flatMap((rows) =>
        Schema.decodeUnknownEffect(Schema.Array(Queries.Member))(rows).pipe(Effect.mapError(Queries.corrupt))
      )
    )

  const remove: Queries.Service["remove"] = (row) =>
    query((data) =>
      Boolean.match(data.entries.get(row.id)?.row.revision === row.revision, {
        onFalse: () => false,
        onTrue: () => {
          Iterable.forEach(
            Iterable.filter(
              data.entries.values(),
              (entry) => entry.row.id === row.id || entry.row.parentId === row.id
            ),
            (entry) => {
              data.entries.delete(entry.row.id)
              data.events.delete(entry.row.id)
            }
          )

          return true
        }
      })
    )

  const append: Queries.Service["append"] = (event) =>
    query((data) => {
      data.events.set(event.id, [...(data.events.get(event.id) ?? []), structuredClone(event)])
    })

  const events: Queries.Service["events"] = (id, after, limit) =>
    query((data) =>
      pipe(
        data.events.get(id) ?? [],
        Array.filter((event) => event.cursor > after),
        Array.take(limit)
      )
    )

  const pause: Queries.Service["pause"] = (queue, paused) =>
    query((data) => {
      Boolean.match(paused, {
        onTrue: () => {
          data.paused.add(queue)
        },
        onFalse: () => {
          data.paused.delete(queue)
        }
      })
    })

  const isPaused: Queries.Service["isPaused"] = (queue) => query((data) => data.paused.has(queue))

  const reserve: Queries.Service["reserve"] = (request) =>
    query((data) =>
      Boolean.match(data.operations.has(request.key), {
        onTrue: () => false,
        onFalse: () => {
          data.operations.set(request.key, null)

          return true
        }
      })
    )

  const record: Queries.Service["record"] = (receipt) =>
    query((data) =>
      Boolean.match(data.operations.get(receipt.request.key) === null, {
        onFalse: () => false,
        onTrue: () => {
          data.operations.set(receipt.request.key, structuredClone(receipt))

          return true
        }
      })
    )

  const receipt: Queries.Service["receipt"] = (key) => query((data) => data.operations.get(key) ?? undefined)

  const history: Queries.Service["history"] = (target, after, limit) =>
    query((data) =>
      pipe(
        data.operations.values(),
        Iterable.map((body, index) => ({ body, sequence: index + 1 })),
        Iterable.flatMap(({ body, sequence }) =>
          Option.fromNullishOr(body).pipe(
            Option.filter(
              (receipt) => sequence > after && (target === undefined || receipt.request.target === target)
            ),
            Option.map((receipt) => ({ sequence, body: receipt })),
            Option.toArray
          )
        ),
        Iterable.take(limit),
        Array.fromIterable
      )
    )

  const meter: Queries.Service["meter"] = (initial) => query((data) => data.meters.get(initial.id) ?? initial)

  const saveMeter: Queries.Service["saveMeter"] = (meter) =>
    query((data) => {
      data.meters.set(meter.id, structuredClone(meter))
    })

  const pruneMeters: Queries.Service["pruneMeters"] = (now, limit) =>
    query((data) =>
      pipe(
        data.meters.values(),
        Iterable.filter((meter) => meter.staleAt !== null && meter.staleAt <= now),
        Iterable.take(limit),
        Iterable.forEach((meter) => {
          data.meters.delete(meter.id)
        })
      )
    )

  const retainedCount: Queries.Service["retainedCount"] = (id, job) =>
    query((data) =>
      Iterable.size(
        Iterable.filter(
          data.entries.values(),
          ({ row }) => row.triggerId === id && Model.identity(row) === Model.identity(job)
        )
      )
    )

  const trigger: Queries.Service["trigger"] = (id) => query((data) => data.triggers.get(id))

  const saveTrigger: Queries.Service["saveTrigger"] = (record, insert) =>
    query((data) =>
      Boolean.match(insert && data.triggers.has(record.definition.id), {
        onTrue: () => false,
        onFalse: () => {
          data.triggers.set(record.definition.id, structuredClone(record))

          return true
        }
      })
    )

  const deleteTrigger: Queries.Service["deleteTrigger"] = (id) =>
    query((data) => {
      data.triggers.delete(id)
    })

  const dueTriggers: Queries.Service["dueTriggers"] = (jobs, now, limit) =>
    query((data) =>
      pipe(
        data.triggers.values(),
        Array.filter(
          (record) =>
            accepts(jobs, record.definition.job) && !record.paused && record.due !== null && record.due <= now
        ),
        Array.sort((a: Schedule.Record, b: Schedule.Record) => Order.Number(a.due ?? 0, b.due ?? 0)),
        Array.take(limit)
      )
    )

  const nextWakeUp: Queries.Service["wakeUp"] = (jobs) => query((data) => wakeUp(data, jobs))

  const notify: Queries.Service["notify"] = (notification) =>
    query((data) => {
      data.notifications.set(notification.id, notification)
    })

  const notifications: Queries.Service["notifications"] = (limit, after) =>
    query((data) =>
      pipe(
        data.notifications.values(),
        Array.filter((entry) => after === undefined || entry.id > after),
        Array.sort((a: Notification, b: Notification) => Order.String(a.id, b.id)),
        Array.take(limit)
      )
    )

  const acknowledge: Queries.Service["acknowledge"] = (notification) =>
    query((data) => {
      Boolean.match(data.notifications.get(notification.id)?.token === notification.token, {
        onTrue: () => {
          data.notifications.delete(notification.id)
        },
        onFalse: () => undefined
      })
    })

  const queries: Queries.Service = {
    exists,
    sample,
    find,
    canClaim,

    insert,
    update,
    members,
    remove,
    append,
    events,
    pause,
    isPaused,
    reserve,
    record,
    receipt,
    history,
    meter,
    saveMeter,
    pruneMeters,
    retainedCount,
    trigger,
    saveTrigger,
    deleteTrigger,
    dueTriggers,
    wakeUp: nextWakeUp,
    notify,
    notifications,
    acknowledge
  }

  return { client, queries }
})
