import * as Array from "effect/Array"
import * as Boolean from "effect/Boolean"
import * as Effect from "effect/Effect"
import * as Match from "effect/Match"
import * as Option from "effect/Option"
import * as Predicate from "effect/Predicate"
import * as Schema from "effect/Schema"
import type { Cleanup } from "../core/Cleanup.ts"
import { Conflict, Invalid, LeaseLost, NotFound } from "../core/Errors.ts"
import * as Model from "../core/Model.ts"
import { maximum } from "../core/Time.ts"
import type * as Client from "./Client.ts"
import * as Queries from "./Queries.ts"

export interface Storage {
  readonly client: Client.Service
  readonly queries: Queries.Service
  readonly cleanup?: Cleanup
}

// An omitted ID in a general query means "any run". Never widen a single-row lookup.
export const byId = (q: Queries.Service, id: string, lock?: Queries.Lock) =>
  Boolean.match(Schema.is(Model.Id)(id), {
    onFalse: () => Effect.undefined,
    onTrue: () =>
      Effect.map(q.find({ id, limit: 1, ...(lock && { lock }) }), (entries) =>
        Option.getOrUndefined(Array.head(entries))
      )
  })

export const lookup = Effect.fnUntraced(function* (
  q: Queries.Service,
  address: Model.Address | string,
  lock?: Queries.Lock
) {
  const id = Match.value(address).pipe(
    Match.when(Match.string, (value) => value),
    Match.orElse((value) => value.id)
  )

  const entry = yield* byId(q, id, lock)

  return yield* Effect.succeed(entry).pipe(
    Effect.filterOrFail(Predicate.isNotUndefined, () => new NotFound()),
    Effect.filterOrFail(
      (found) => typeof address === "string" || Model.identity(found.row) === Model.identity(address),
      () => new NotFound()
    )
  )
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
    ...(retry && { retry }),
    availableAt: row.availableAt,
    failure: row.details.failure,
    progress: row.details.progress
  })

interface Origin {
  readonly parent?: { readonly id: string; readonly position: number }
  readonly trigger?: { readonly id: string; readonly serial: boolean }
  readonly previousId?: string
}

const readyState = (availableAt: number, now: number): Model.State =>
  Boolean.match(availableAt > now, {
    onTrue: () => "Scheduled" as const,
    onFalse: () => "Queued" as const
  })

const initial = (input: Model.Submission, now: number, origin: Origin): Model.Row => ({
  // oxlint-disable-next-line effecttsgo/crypto-random-uuid -- Use stable host Web Crypto synchronously without adding a SecureRandom service to storage.
  id: globalThis.crypto.randomUUID(),
  name: input.name,
  version: input.version,
  key: Option.match(Option.fromNullishOr(input.key), {
    onNone: () => null,
    onSome: (key) =>
      Match.value(origin).pipe(
        Match.when({ trigger: Predicate.isNotUndefined }, () => `t:${key}`),
        Match.orElse(() =>
          Boolean.match(input.signal === null, { onTrue: () => `s:${key}`, onFalse: () => `w:${key}` })
        )
      )
  }),
  state: readyState(input.availableAt, now),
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
  const entries = yield* q.find({ job: input, key, lock: "update", limit: 1 })

  return yield* Option.match(Array.head(entries), {
    onNone: () => Effect.undefined,
    onSome: (entry) =>
      Effect.succeed(entry).pipe(
        Effect.filterOrFail(
          (found) =>
            found.input.projection === input.input.projection && found.row.details.signal === input.signal,
          () => new Conflict({ reason: "key" })
        ),
        Effect.map((found) => found.row)
      )
  })
})

/** Replaying an unjournaled activity can cross the deadline of an already committed run. */
export const submit = Effect.fnUntraced(function* (storage: Storage, input: Model.Submission, now: number) {
  const expired = input.deadline !== null && input.deadline <= Math.max(now, input.availableAt)

  return yield* Boolean.match(expired, {
    onFalse: () => insert(storage, input, now),
    onTrue: () =>
      Effect.gen(function* () {
        const invalid = () => new Invalid({ field: "deadline" })

        const key = yield* Effect.succeed(input.key).pipe(
          Effect.filterOrFail(Predicate.isNotNull, invalid),
          Effect.filterOrFail(() => input.signal !== null, invalid)
        )

        return yield* existing(storage.queries, input, `w:${key}`).pipe(
          Effect.filterOrFail(Predicate.isNotUndefined, invalid),
          Effect.map((row) => ({ row, submission: "Existing" as const }))
        )
      })
  })
})

export const insert = Effect.fnUntraced(function* (
  storage: Storage,
  input: Model.Submission,
  now: number,
  origin: Origin = {}
) {
  const q = storage.queries
  const row = initial(input, now, origin)

  return yield* Boolean.match(yield* q.insert(row, input.input), {
    onFalse: () =>
      Effect.gen(function* () {
        const key = yield* Effect.succeed(row.key).pipe(
          Effect.filterOrFail(Predicate.isNotNull, Queries.writeError)
        )

        return yield* existing(q, input, key).pipe(
          Effect.filterOrFail(Predicate.isNotUndefined, Queries.writeError),
          Effect.map((row) => ({ row, submission: "Existing" as const }))
        )
      }),
    onTrue: () =>
      Effect.gen(function* () {
        yield* append(
          q,
          row,
          Boolean.match(!!origin.previousId, {
            onTrue: () => "Retried" as const,
            onFalse: () => "Submitted" as const
          })
        )

        yield* Effect.suspend(() =>
          storage.client.wake(Math.min(row.availableAt, row.deadline ?? maximum))
        ).pipe(Effect.when(Effect.succeed(!origin.parent)))

        return { row, submission: "Inserted" as const }
      })
  })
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

  const retention = Boolean.match(state === "Succeeded", {
    onTrue: () => policy?.successRetention,
    onFalse: () => policy?.failureRetention
  })

  // Keep the key and result until the workflow has journaled the submission
  // and consumed its outcome. Delivery can precede both of those writes.
  return Boolean.match(retention === null || row.details.signal !== null, {
    onTrue: () => null,
    onFalse: () => Math.min(maximum, now + (retention ?? 604_800_000))
  })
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
  state: Boolean.match(retry, {
    onTrue: () => "Retrying" as const,
    onFalse: () => readyState(availableAt, now)
  }),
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

  const written = yield* q.update(previous, row, fence)

  const saved = yield* Effect.gen(function* () {
    yield* append(q, row, action, retry)

    yield* Boolean.match(Model.terminal(row.state), {
      onTrue: () =>
        Effect.gen(function* () {
          yield* Option.match(Option.fromNullishOr(row.details.signal), {
            onNone: () => Effect.void,
            onSome: (token) => q.notify({ id: row.id, token, state: row.state })
          })

          const wake = row.details.signal !== null || previous.fifoKey !== null || previous.triggerId !== null
          yield* Effect.suspend(() => storage.client.wake(now)).pipe(Effect.when(Effect.succeed(wake)))
        }),
      onFalse: () => {
        const at = Math.min(
          row.deadline ?? maximum,
          row.leaseUntil ?? maximum,
          Boolean.match(Model.ready(row.state), { onTrue: () => row.availableAt, onFalse: () => maximum })
        )

        return Effect.suspend(() => storage.client.wake(at)).pipe(Effect.when(Effect.succeed(at < maximum)))
      }
    })

    return row
  }).pipe(Effect.when(Effect.succeed(written)))

  return Option.getOrUndefined(saved)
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
