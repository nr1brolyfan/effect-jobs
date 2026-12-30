import { Effect, Predicate, Schema } from "effect"
import type { Cleanup } from "../core/Cleanup.js"
import { Conflict, Invalid, LeaseLost, NotFound } from "../core/Errors.js"
import * as Model from "../core/Model.js"
import { maximum } from "../core/Time.js"
import type * as Client from "./Client.js"
import * as Queries from "./Queries.js"

export interface Storage {
  readonly client: Client.Service
  readonly queries: Queries.Service
  readonly cleanup?: Cleanup
}

// An omitted ID in a general query means "any run". Never widen a single-row lookup.
export const byId = (q: Queries.Service, id: string, lock?: Queries.Lock) =>
  Schema.is(Model.Id)(id)
    ? Effect.map(q.find({ id, limit: 1, ...(lock ? { lock } : {}) }), (entries) => entries[0])
    : Effect.undefined

export const lookup = Effect.fnUntraced(function* (
  q: Queries.Service,
  address: Model.Address | string,
  lock?: Queries.Lock
) {
  const entry = yield* byId(q, typeof address === "string" ? address : address.id, lock)

  if (!entry || (typeof address !== "string" && Model.identity(entry.row) !== Model.identity(address))) {
    return yield* new NotFound()
  }

  return entry
})

const append = (
  q: Queries.Service,
  row: Model.Row,
  action: Model.Event["action"],
  retry?: Model.RetryReason
) =>
  q.append({
    id: row.id,
    name: row.name,
    version: row.version,
    cursor: row.revision,
    at: row.updatedAt,
    state: row.state,
    action,
    attempt: row.details.attempt,
    ...(retry ? { retry } : {}),
    availableAt: row.availableAt,
    failure: row.details.failure,
    progress: row.details.progress
  })

interface Origin {
  readonly parent?: { readonly id: string; readonly position: number }
  readonly trigger?: { readonly id: string; readonly serial: boolean }
  readonly previousId?: string
}

const initial = (input: Model.Submission, now: number, origin: Origin): Model.Row => ({
  id: globalThis.crypto.randomUUID(),
  name: input.name,
  version: input.version,
  key: input.key === null ? null : `${origin.trigger ? "t" : input.signal === null ? "s" : "w"}:${input.key}`,
  state: input.availableAt > now ? "Scheduled" : "Queued",
  queue: input.queue,
  priority: input.priority,
  availableAt: input.availableAt,
  deadline: input.deadline,
  leaseUntil: null,
  cleanupAt: null,
  createdAt: now,
  updatedAt: now,
  parentId: origin.parent?.id ?? null,
  position: origin.parent?.position ?? null,
  triggerId: origin.trigger?.id ?? null,
  revision: 1,
  routed: false,
  fifoKey: null,
  details: {
    format: 1,
    worker: null,
    attempt: 0,
    retries: 0,
    generation: 0,
    recoveries: 0,
    firstAttemptAt: null,
    lastAttemptAt: null,
    metadata: input.metadata,
    signal: input.signal,
    serialTrigger: origin.trigger?.serial ?? false,
    previousId: origin.previousId ?? null,
    execution: null,
    pausedFrom: null,
    family: null,
    progress: null,
    result: null,
    failure: null
  }
})

const existing = Effect.fnUntraced(function* (q: Queries.Service, input: Model.Submission, key: string) {
  const [entry] = yield* q.find({ job: input, key, lock: "update", limit: 1 })

  if (!entry) {
    return undefined
  }

  if (entry.input.projection !== input.input.projection || entry.row.details.signal !== input.signal) {
    return yield* new Conflict({ reason: "key" })
  }

  return entry.row
})

/** Replaying an unjournaled activity can cross the deadline of an already committed run. */
export const submit = Effect.fnUntraced(function* (storage: Storage, input: Model.Submission, now: number) {
  if (input.deadline !== null && input.deadline <= Math.max(now, input.availableAt)) {
    if (input.signal !== null && input.key !== null) {
      const match = yield* existing(storage.queries, input, `w:${input.key}`)

      if (match) {
        return match
      }
    }

    return yield* new Invalid({ field: "deadline" })
  }

  return yield* insert(storage, input, now)
})

export const insert = Effect.fnUntraced(function* (
  storage: Storage,
  input: Model.Submission,
  now: number,
  origin: Origin = {}
) {
  const q = storage.queries
  const row = initial(input, now, origin)

  if (!(yield* q.insert(row, input.input))) {
    if (row.key === null) {
      return yield* Queries.writeError()
    }

    const match = yield* existing(q, input, row.key)

    if (!match) {
      return yield* Queries.writeError()
    }

    return match
  }

  yield* append(q, row, origin.previousId ? "Retried" : "Submitted")

  if (!origin.parent) {
    yield* storage.client.wake(Math.min(row.availableAt, row.deadline ?? maximum))
  }

  return row
})

export const copy = (entry: Queries.Entry, now: number): Model.Submission => ({
  name: entry.row.name,
  version: entry.row.version,
  queue: entry.row.queue,
  priority: entry.row.priority,
  metadata: entry.row.details.metadata,
  key: null,
  availableAt: now,
  deadline: entry.row.deadline,
  input: entry.input,
  signal: null
})

export const cleanupAt = (row: Model.Row, state: Model.State, now: number) => {
  const policy = row.details.execution?.settings
  const retention = state === "Succeeded" ? policy?.successRetention : policy?.failureRetention

  // Keep the key and result until the workflow has journaled the submission
  // and consumed its outcome. Delivery can precede both of those writes.
  return retention === null || row.details.signal !== null
    ? null
    : Math.min(maximum, now + (retention ?? 604_800_000))
}

export const terminal = (
  row: Model.Row,
  state: "Succeeded" | "Defected" | "Failed" | "Cancelled" | "Expired",
  now: number,
  failure: Model.Failure | null = null,
  result: string | null = null
): Model.Row => {
  return {
    ...row,
    state,
    leaseUntil: null,
    cleanupAt: cleanupAt(row, state, now),
    details: { ...row.details, worker: null, pausedFrom: null, failure, result }
  }
}

export const ready = (row: Model.Row, now: number, availableAt: number, retry = false): Model.Row => ({
  ...row,
  state: retry ? "Retrying" : availableAt > now ? "Scheduled" : "Queued",
  availableAt,
  leaseUntil: null,
  details: { ...row.details, worker: null, pausedFrom: null }
})

export const pause = (row: Model.Row): Model.Row => ({
  ...row,
  state: "Paused",
  details: { ...row.details, pausedFrom: row.state }
})

/** Call only while holding the row lock. Revision and audit cursor advance together. */
const transition = Effect.fnUntraced(function* (
  storage: Storage,
  previous: Model.Row,
  next: Model.Row,
  now: number,
  action: Model.Event["action"],
  fence: boolean,
  retry?: Model.RetryReason
) {
  const q = storage.queries
  const row = { ...next, revision: previous.revision + 1, updatedAt: now }

  if (!(yield* q.update(previous, row, fence))) {
    return undefined
  }

  yield* append(q, row, action, retry)

  if (Model.terminal(row.state)) {
    if (row.details.signal !== null) {
      yield* q.notify({ id: row.id, token: row.details.signal, state: row.state })
    }

    if (row.details.signal !== null || previous.fifoKey !== null || previous.triggerId !== null) {
      yield* storage.client.wake(now)
    }
  } else {
    const at = Math.min(
      row.deadline ?? maximum,
      row.leaseUntil ?? maximum,
      Model.ready(row.state) ? row.availableAt : maximum
    )

    if (at < maximum) {
      yield* storage.client.wake(at)
    }
  }

  return row
})

export const save = (
  storage: Storage,
  previous: Model.Row,
  next: Model.Row,
  now: number,
  action: Model.Event["action"]
) =>
  transition(storage, previous, next, now, action, false).pipe(
    Effect.filterOrFail(Predicate.isNotUndefined, Queries.writeError)
  )

export const settle = (
  storage: Storage,
  previous: Model.Row,
  next: Model.Row,
  now: number,
  action: Model.Event["action"],
  retry?: Model.RetryReason
) =>
  transition(storage, previous, next, now, action, true, retry).pipe(
    Effect.filterOrFail(Predicate.isNotUndefined, () => new LeaseLost())
  )
