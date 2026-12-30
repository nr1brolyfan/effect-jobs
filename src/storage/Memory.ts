import { Context, Effect, Option, Schema, Semaphore } from "effect"
import type { Sample } from "../core/Diagnostics.js"
import { TransactionRequired } from "../core/Errors.js"
import * as Model from "../core/Model.js"
import type * as Operation from "../core/Operation.js"
import type * as Schedule from "../core/Schedule.js"
import type { Notification } from "../core/Store.js"
import * as Client from "./Client.js"
import * as Queries from "./Queries.js"

interface Database {
  sequence: number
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
  open: boolean
  data: Database
  readonly children: Semaphore.Semaphore
}

class Active extends Context.Service<Active, Session>()("effect-jobs/memory/Active") {}

// Rows are immutable. Use a new index per transaction and publish the snapshot only on success.
const copy = (data?: Database): Database => ({
  sequence: data?.sequence ?? 0,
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

const accepts = (jobs: Queries.Jobs, job: Model.Reference) => jobs.some((entry) => same(entry, job))

// A serial successor does not occupy FIFO while its predecessor waits on
// children. Different families may need one another's keys.
const waitsForChild = (data: Database, other: Queries.Entry) => {
  if (!other.row.details.serialTrigger || other.row.triggerId === null) {
    return false
  }

  for (const child of data.entries.values()) {
    if (child.row.parentId !== null && !Model.terminal(child.row.state)) {
      const parent = data.entries.get(child.row.parentId)

      if (
        parent &&
        parent.sequence < other.sequence &&
        parent.row.triggerId === other.row.triggerId &&
        !Model.terminal(parent.row.state)
      ) {
        return true
      }
    }
  }

  return false
}

const canClaim = (data: Database, entry: Queries.Entry, jobs: Queries.Jobs) => {
  const { row } = entry
  const parent = row.parentId === null ? undefined : data.entries.get(row.parentId)?.row
  const triggerId = row.triggerId ?? parent?.triggerId

  if (
    data.paused.has(row.queue) ||
    (row.parentId !== null && parent?.state !== "WaitingForChildren") ||
    (triggerId && data.triggers.get(triggerId)?.cancelAfter)
  ) {
    return false
  }

  if (row.fifoKey !== null || row.details.serialTrigger) {
    for (const other of data.entries.values()) {
      if (other.sequence >= entry.sequence || Model.terminal(other.row.state)) {
        continue
      }

      if (row.details.serialTrigger && row.triggerId !== null && row.triggerId === other.row.triggerId) {
        return false
      }

      if (
        row.fifoKey !== null &&
        (row.fifoKey === other.row.fifoKey ||
          (!other.row.routed &&
            (same(row, other.row) || (row.fifoKey.startsWith("policy:") && accepts(jobs, other.row))))) &&
        !waitsForChild(data, other)
      ) {
        return false
      }
    }
  }

  return true
}

const enabled = (data: Database, entry: Queries.Entry, jobs: Queries.Jobs) => {
  for (const rule of entry.row.details.execution?.rules ?? []) {
    if (rule.algorithm === "concurrency") {
      const meter = data.meters.get(rule.id)

      if (meter?.algorithm === "concurrency" && meter.used >= rule.limit) {
        return false
      }
    }
  }

  return canClaim(data, entry, jobs)
}

const wakeUp = (data: Database, jobs: Queries.Jobs) => {
  let next: number | null = null

  const include = (at: number | null) => {
    if (at !== null && (next === null || at < next)) {
      next = at
    }
  }

  for (const entry of data.entries.values()) {
    const row = entry.row

    if (!accepts(jobs, row) || Model.terminal(row.state)) {
      continue
    }

    if (!row.details.family?.stopping) {
      include(row.deadline)
    }

    include(row.leaseUntil)

    if (!row.routed) {
      include(row.createdAt)
    } else if (Model.ready(row.state) && enabled(data, entry, jobs)) {
      include(row.availableAt)
    }
  }

  for (const record of data.triggers.values()) {
    if (!record.paused && accepts(jobs, record.definition.job)) {
      include(record.due)
    }
  }

  return next
}

export const make = Effect.sync(() => {
  let committed = copy()
  const owner = {}
  const lock = Semaphore.makeUnsafe(1)

  const current = Effect.gen(function* () {
    const session = yield* Effect.serviceOption(Active)

    if (Option.isNone(session)) {
      return undefined
    }

    if (session.value.owner !== owner || !session.value.open) {
      return yield* new TransactionRequired({ reason: session.value.open ? "active" : "ended" })
    }

    return session.value
  })

  const begin: Client.Transaction = Effect.fnUntraced(function* <A, E, R>(body: Effect.Effect<A, E, R>) {
    const parent = yield* current

    return yield* (parent?.children ?? lock).withPermit(
      Effect.gen(function* () {
        if (parent && !parent.open) {
          return yield* new TransactionRequired({ reason: "ended" })
        }

        const session = {
          owner,
          open: true,
          data: copy(parent?.data ?? committed),
          children: Semaphore.makeUnsafe(1)
        }

        const value = yield* Effect.provideService(body, Active, session).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              session.open = false
            })
          )
        )

        if (parent) {
          if (!parent.open) {
            return yield* new TransactionRequired({ reason: "ended" })
          }

          parent.data = session.data
        } else {
          committed = session.data
        }

        return value
      })
    )
  })

  const client = Client.make({ identity: owner, defaultMode: "standalone", current, begin })

  const query = <A>(f: (data: Database) => A): Queries.Query<A> =>
    Effect.flatMap(Effect.serviceOption(Active), (session) => {
      if (Option.isSome(session) && (!session.value.open || session.value.owner !== owner)) {
        return Effect.fail(Queries.writeError())
      }

      const data = Option.isSome(session) ? session.value.data : committed

      return Effect.succeed(structuredClone(f(data)))
    })

  const queries: Queries.Service = {
    sample: (after, limit, queue) =>
      query((data) => {
        const samples: Array<Sample> = []

        for (const entry of data.entries.values()) {
          const { sequence, row } = entry
          const signal = data.notifications.has(row.id) ? row.id : null

          if (
            sequence <= after ||
            (queue !== undefined && queue !== row.queue) ||
            (Model.terminal(row.state) && signal === null)
          ) {
            continue
          }

          samples.push({
            sequence,
            name: row.name,
            version: row.version,
            state: row.state,
            availableAt: row.availableAt,
            leaseUntil: row.leaseUntil,
            deadline: row.deadline,
            pausedQueue: data.paused.has(row.queue) ? row.queue : null,
            signal
          })

          if (samples.length === limit) {
            break
          }
        }

        return samples
      }),
    find: (search) =>
      query((data) =>
        Array.from(data.entries.values())
          .filter(
            (entry) =>
              Queries.matches(entry, search) &&
              (search.due === undefined || enabled(data, entry, search.jobs ?? [])) &&
              (search.purge === undefined || !data.notifications.has(entry.row.id))
          )
          .sort(search.due === undefined ? (a, b) => a.sequence - b.sequence : Queries.order)
          .slice(0, search.limit)
      ),
    canClaim: (id, jobs) =>
      query((data) => {
        const entry = data.entries.get(id)

        return entry !== undefined && canClaim(data, entry, jobs)
      }),
    insert: (row, input) =>
      query((data) => {
        for (const existing of data.entries.values()) {
          if (duplicate(row, existing.row)) {
            return false
          }
        }

        data.entries.set(row.id, structuredClone({ sequence: ++data.sequence, row, input }))

        return true
      }),
    update: (previous, row, fence) =>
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
      }),
    members: (parentId) =>
      query((data) =>
        Array.from(data.entries.values())
          .filter((entry) => entry.row.parentId === parentId)
          .map((entry) => ({
            id: entry.row.id,
            state: entry.row.state,
            position: entry.row.position,
            cleanupAt: entry.row.cleanupAt
          }))
      ).pipe(
        Effect.flatMap((rows) =>
          Schema.decodeUnknownEffect(Schema.Array(Queries.Member))(rows).pipe(
            Effect.mapError(Queries.corrupt)
          )
        )
      ),
    remove: (row) =>
      query((data) => {
        if (data.entries.get(row.id)?.row.revision !== row.revision) {
          return false
        }

        for (const entry of data.entries.values()) {
          if (entry.row.id === row.id || entry.row.parentId === row.id) {
            data.entries.delete(entry.row.id)
            data.events.delete(entry.row.id)
          }
        }

        return true
      }),
    append: (event) =>
      query((data) => {
        data.events.set(event.id, [...(data.events.get(event.id) ?? []), structuredClone(event)])
      }),
    events: (id, after, limit) =>
      query((data) => (data.events.get(id) ?? []).filter((event) => event.cursor > after).slice(0, limit)),
    pause: (queue, paused) =>
      query((data) => {
        if (paused) {
          data.paused.add(queue)
        } else {
          data.paused.delete(queue)
        }
      }),
    isPaused: (queue) => query((data) => data.paused.has(queue)),
    reserve: (request) =>
      query((data) => {
        if (data.operations.has(request.key)) {
          return false
        }

        data.operations.set(request.key, null)

        return true
      }),
    record: (receipt) =>
      query((data) => {
        if (data.operations.get(receipt.request.key) !== null) {
          return false
        }

        data.operations.set(receipt.request.key, structuredClone(receipt))

        return true
      }),
    receipt: (key) => query((data) => data.operations.get(key) ?? undefined),
    history: (target, after, limit) =>
      query((data) =>
        Array.from(data.operations.values())
          .flatMap((body, index) =>
            index >= after && body && (target === undefined || body.request.target === target)
              ? [{ sequence: index + 1, body }]
              : []
          )
          .slice(0, limit)
      ),
    meter: (initial) => query((data) => data.meters.get(initial.id) ?? initial),
    saveMeter: (meter) =>
      query((data) => {
        data.meters.set(meter.id, structuredClone(meter))
      }),
    pruneMeters: (now, limit) =>
      query((data) => {
        let count = 0

        for (const meter of data.meters.values()) {
          if (meter.staleAt !== null && meter.staleAt <= now) {
            data.meters.delete(meter.id)

            if (++count === limit) {
              break
            }
          }
        }
      }),
    retainedCount: (id, job) =>
      query((data) => {
        let total = 0

        for (const { row } of data.entries.values()) {
          if (row.triggerId === id && Model.identity(row) === Model.identity(job)) {
            total++
          }
        }

        return total
      }),
    trigger: (id) => query((data) => data.triggers.get(id)),
    saveTrigger: (record, insert) =>
      query((data) => {
        if (insert && data.triggers.has(record.definition.id)) {
          return false
        }

        data.triggers.set(record.definition.id, structuredClone(record))

        return true
      }),
    deleteTrigger: (id) =>
      query((data) => {
        data.triggers.delete(id)
      }),
    dueTriggers: (jobs, now, limit) =>
      query((data) =>
        Array.from(data.triggers.values())
          .filter(
            (record) =>
              accepts(jobs, record.definition.job) &&
              !record.paused &&
              record.due !== null &&
              record.due <= now
          )
          .sort((a, b) => (a.due ?? 0) - (b.due ?? 0))
          .slice(0, limit)
      ),
    wakeUp: (jobs) => query((data) => wakeUp(data, jobs)),
    notify: (notification) =>
      query((data) => {
        data.notifications.set(notification.id, notification)
      }),
    notifications: (limit, after) =>
      query((data) =>
        Array.from(data.notifications.values())
          .filter((entry) => after === undefined || entry.id > after)
          .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
          .slice(0, limit)
      ),
    acknowledge: (notification) =>
      query((data) => {
        if (data.notifications.get(notification.id)?.token === notification.token) {
          data.notifications.delete(notification.id)
        }
      })
  }

  return { client, queries }
})
