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
import type * as Model from "../core/Model.js"
import type { Cursor } from "../core/Store.js"
import type * as Queries from "../storage/Queries.js"

type Runs = { readonly [K in keyof Model.Row | "sequence" | "space" | "owner" | "generation"]: Column }
type Catalog = Pick<Runs, "name" | "version">

const terminal = ["Succeeded", "Failed", "Defected", "Cancelled", "Expired"]
export const unfinished = (t: Runs) => notInArray(t.state, terminal)
export const diagnostic = (t: Runs, signal: Column, space: string, after: number, queue?: string) =>
  and(
    eq(t.space, space),
    gt(t.sequence, after),
    queue === undefined ? undefined : eq(t.queue, queue),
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

// A serial occurrence waits for the entire previous family. If it is
// ahead of a child on that FIFO key, let the key advance through the child.
export const waitsForChild = (parent: Runs, child: Runs, other: Runs, t: Runs, serial: SQL) =>
  and(
    precedesTrigger(parent, other, serial),
    eq(child.space, parent.space),
    gt(child.sequence, other.sequence),
    eq(child.fifoKey, t.fifoKey),
    unfinished(child)
  )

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

export const ready = (t: Runs) => inArray(t.state, ["Queued", "Scheduled", "Retrying"])
export const same = (t: Catalog, job: Model.Reference) =>
  and(eq(t.name, job.name), eq(t.version, job.version))
export const catalog = (t: Catalog, jobs: Queries.Jobs) =>
  or(...jobs.map((job) => same(t, job))) ?? inArray(t.name, [])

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
  enabled: (jobs: Queries.Jobs) => ReadonlyArray<SQL>,
  unpinned: SQL
) =>
  and(
    eq(t.space, space),
    search.id === undefined ? undefined : eq(t.id, search.id),
    search.job === undefined ? undefined : same(t, search.job),
    search.jobs === undefined ? undefined : catalog(t, search.jobs),
    search.status === undefined ? undefined : eq(t.state, search.status),
    search.queue === undefined ? undefined : eq(t.queue, search.queue),
    search.parentId === undefined ? undefined : eq(t.parentId, search.parentId),
    search.triggerId === undefined ? undefined : eq(t.triggerId, search.triggerId),
    search.key === undefined ? undefined : eq(t.key, search.key),
    search.after === undefined ? undefined : gt(t.sequence, search.after),
    search.unfinished ? unfinished(t) : undefined,
    search.unrouted ? and(eq(t.routed, false), unfinished(t)) : undefined,
    search.cursor ? after(t, search.cursor) : undefined,
    search.due === undefined
      ? undefined
      : and(
          eq(t.routed, true),
          ready(t),
          ...enabled(search.jobs ?? []),
          lte(t.availableAt, search.due),
          or(isNull(t.deadline), gt(t.deadline, search.due))
        ),
    search.recover === undefined
      ? undefined
      : and(
          unfinished(t),
          recoverable(t),
          or(lte(t.leaseUntil, search.recover), lte(t.deadline, search.recover))
        ),
    search.purge === undefined
      ? undefined
      : and(
          isNull(t.parentId),
          inArray(t.state, terminal),
          isNotNull(t.cleanupAt),
          lte(t.cleanupAt, search.purge),
          unpinned
        )
  )

export const order = (t: Runs, request: Queries.Search) =>
  request.due === undefined ? [asc(t.sequence)] : [desc(t.priority), asc(t.availableAt), asc(t.sequence)]

export const write = (t: Runs, space: string, row: Model.Row, fence: boolean, now: SQL) =>
  and(
    eq(t.space, space),
    eq(t.id, row.id),
    eq(t.revision, row.revision),
    eq(t.state, row.state),
    fence
      ? and(eq(t.generation, row.details.generation), eq(t.owner, row.details.worker), gt(t.leaseUntil, now))
      : undefined
  )

export const address = (t: Pick<Runs, "space" | "id">, space: string, id: string) =>
  and(eq(t.space, space), eq(t.id, id))
