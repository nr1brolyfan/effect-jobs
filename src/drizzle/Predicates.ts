import {
  and,
  asc,
  type Column,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  like,
  lt,
  lte,
  ne,
  notInArray,
  or,
  type SQL
} from "drizzle-orm"
import * as Array from "effect/Array"
import * as Boolean from "effect/Boolean"
import * as Option from "effect/Option"
import type * as Model from "../core/Model.ts"
import type { Cursor } from "../core/Store.ts"
import type * as Queries from "../storage/Queries.ts"

type Runs = { readonly [K in keyof Model.Row | "sequence" | "space" | "owner" | "generation"]: Column }
type Catalog = Pick<Runs, "name" | "version">

export const optional = <A>(value: A | undefined, predicate: (value: A) => SQL | undefined) =>
  Option.match(Option.fromUndefinedOr(value), { onNone: () => undefined, onSome: predicate })

const terminal = ["Succeeded", "Failed", "Defected", "Cancelled", "Expired"]
export const unfinished = (t: Runs) => notInArray(t.state, terminal)
export const diagnostic = (t: Runs, signal: Column, space: string, after: number, queue?: string) =>
  and(
    eq(t.space, space),
    gt(t.sequence, after),
    optional(queue, (value) => eq(t.queue, value)),
    isNull(t.cleanupAt),
    or(unfinished(t), isNotNull(signal))
  )
// A waiting parent already stopping its family has no lease to recover. The
// children must stay visible even when the recovery batch contains one row.
export const recoverable = (t: Runs) => or(ne(t.state, "CancelRequested"), isNotNull(t.leaseUntil))

// Only suppress availability. Lease and deadline recovery must still wake the worker.
export const saturated = (
  runs: Runs,
  requirements: Pick<Runs, "space" | "id"> & { readonly capacity: Column },
  meters: { readonly algorithm: Column; readonly used: Column }
) =>
  and(
    eq(requirements.space, runs.space),
    eq(requirements.id, runs.id),
    eq(meters.algorithm, "concurrency"),
    gte(meters.used, requirements.capacity)
  )

/** Skip blocked heads before LIMIT. Claim rechecks these conditions under its locks. */
export const precedesTrigger = (other: Runs, t: Runs, serial: SQL) =>
  and(
    isNotNull(t.triggerId),
    serial,
    eq(other.space, t.space),
    eq(other.triggerId, t.triggerId),
    lt(other.sequence, t.sequence),
    unfinished(other)
  )

// A serial successor waiting for an earlier family has no FIFO position:
// children of multiple families can depend on one another's keys.
export const waitsForChild = (parent: Runs, child: Runs, other: Runs, serial: SQL) =>
  and(precedesTrigger(parent, other, serial), eq(child.space, parent.space), unfinished(child))

export const blocks = (other: Runs, t: Runs, jobs: Queries.Jobs, independent: SQL) =>
  and(
    eq(other.space, t.space),
    isNotNull(t.fifoKey),
    lt(other.sequence, t.sequence),
    unfinished(other),
    or(
      eq(other.fifoKey, t.fifoKey),
      and(
        eq(other.routed, false),
        or(
          and(eq(other.name, t.name), eq(other.version, t.version)),
          and(like(t.fifoKey, "policy:%"), catalog(other, jobs))
        )
      )
    ),
    independent
  )

export const blocksChild = (other: Runs, t: Runs, replacing: SQL) =>
  and(
    eq(other.space, t.space),
    eq(other.id, t.parentId),
    or(ne(other.state, "WaitingForChildren"), replacing)
  )

// Expose the fixed partial-index predicates even to generic PostgreSQL plans.
// Only protocol constants are inlined; keep catalog, time and cursor values bound.
export const unrouted = (t: Runs) => eq(t.routed, false).inlineParams()
export const routedReady = (t: Runs) =>
  and(eq(t.routed, true).inlineParams(), inArray(t.state, ["Queued", "Scheduled", "Retrying"]).inlineParams())
export const same = (t: Catalog, job: Model.Reference) =>
  and(eq(t.name, job.name), eq(t.version, job.version))
export const catalog = (t: Catalog, jobs: Queries.Jobs) =>
  or(...Array.map(jobs, (job) => same(t, job))) ?? inArray(t.name, [])

export const after = (t: Runs, cursor: Cursor) =>
  or(
    lt(t.priority, cursor.row.priority),
    and(eq(t.priority, cursor.row.priority), gt(t.availableAt, cursor.row.availableAt)),
    and(
      eq(t.priority, cursor.row.priority),
      eq(t.availableAt, cursor.row.availableAt),
      gt(t.sequence, cursor.sequence)
    )
  )

export const search = (
  t: Runs,
  space: string,
  search: Queries.Search,
  enabled: (jobs: Queries.Jobs) => ReadonlyArray<SQL | undefined>,
  unpinned: SQL
) =>
  and(
    eq(t.space, space),
    optional(search.id, (value) => eq(t.id, value)),
    optional(search.job, (value) => same(t, value)),
    optional(search.jobs, (value) => catalog(t, value)),
    optional(search.status, (value) => eq(t.state, value)),
    optional(search.queue, (value) => eq(t.queue, value)),
    optional(search.parentId, (value) => eq(t.parentId, value)),
    optional(search.triggerId, (value) => eq(t.triggerId, value)),
    optional(search.key, (value) => eq(t.key, value)),
    optional(search.after, (value) => gt(t.sequence, value)),
    Boolean.match(search.unfinished ?? false, { onTrue: () => unfinished(t), onFalse: () => undefined }),
    Boolean.match(search.unrouted ?? false, {
      onTrue: () => and(unrouted(t), unfinished(t)),
      onFalse: () => undefined
    }),
    optional(search.cursor, (cursor) => after(t, cursor)),
    optional(search.due, (due) =>
      and(
        routedReady(t),
        ...enabled(search.jobs ?? []),
        lte(t.availableAt, due),
        or(isNull(t.deadline), gt(t.deadline, due))
      )
    ),
    optional(search.recover, (recover) =>
      and(unfinished(t), recoverable(t), or(lte(t.leaseUntil, recover), lte(t.deadline, recover)))
    ),
    optional(search.purge, (purge) =>
      and(
        isNull(t.parentId),
        inArray(t.state, terminal),
        isNotNull(t.cleanupAt),
        lte(t.cleanupAt, purge),
        unpinned
      )
    )
  )

export const order = (t: Runs, request: Queries.Search) =>
  Boolean.match(request.due === undefined, {
    onTrue: () => [asc(t.sequence)],
    onFalse: () => [desc(t.priority), asc(t.availableAt), asc(t.sequence)]
  })

export const write = (t: Runs, space: string, row: Model.Row, fence: boolean) =>
  and(
    eq(t.space, space),
    eq(t.id, row.id),
    eq(t.revision, row.revision),
    eq(t.state, row.state),
    Boolean.match(fence, {
      onTrue: () => and(eq(t.generation, row.details.generation), eq(t.owner, row.details.worker)),
      onFalse: () => undefined
    })
  )

export const address = (t: Pick<Runs, "space" | "id">, space: string, id: string) =>
  and(eq(t.space, space), eq(t.id, id))
