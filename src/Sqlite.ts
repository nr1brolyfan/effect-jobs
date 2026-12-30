/** Effect SQLite, including a database made over one Durable Object's full storage. */
import {
  and,
  asc,
  count,
  eq,
  exists,
  getColumns,
  gt,
  inArray,
  isNotNull,
  isNull,
  lte,
  not,
  notExists,
  sql,
  type SQL
} from "drizzle-orm"
import type { EffectDrizzleQueryError, QueryEffectHKTBase } from "drizzle-orm/effect-core"
import { alias } from "drizzle-orm/sqlite-core"
import type { SQLiteEffectDatabase } from "drizzle-orm/sqlite-core/effect"
import * as Array from "effect/Array"
import * as Boolean from "effect/Boolean"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { Sample } from "./core/Diagnostics.ts"
import { Store } from "./core/Store.ts"
import * as Connection from "./drizzle/Connection.ts"
import * as Migration from "./drizzle/Migration.ts"
import * as Where from "./drizzle/Predicates.ts"
import {
  events,
  meters,
  operations,
  queues,
  requirements,
  runs,
  signals,
  triggers
} from "./drizzle/SqliteTables.ts"
import * as Wire from "./drizzle/Wire.ts"
import * as Queries from "./storage/Queries.ts"

export type { Options } from "./drizzle/Connection.ts"
interface Query extends QueryEffectHKTBase {
  readonly error: EffectDrizzleQueryError
  readonly context: never
}
export type Database = Pick<
  SQLiteEffectDatabase<Query, ReadonlyArray<Record<string, unknown>>>,
  "select" | "insert" | "update" | "delete"
> &
  Connection.Database
export const migration = Migration.migration("sqlite")

const { sequence, json, projection, owner, generation, ...row } = getColumns(runs)
const selection = { sequence, row, owner, generation, input: { json, projection } }

const queries = (db: Database, space: string): Queries.Service => {
  const other = alias(runs, "other")
  const parent = alias(runs, "parent")
  const child = alias(runs, "child")
  const serial = (t: typeof runs | typeof other) => sql`json_extract(${t.details}, '$.serialTrigger') = 1`

  const replacing = (t: typeof runs | typeof other) =>
    exists(
      db
        .select({ id: triggers.id })
        .from(triggers)
        .where(
          and(
            eq(triggers.space, t.space),
            eq(triggers.id, t.triggerId),
            sql`json_extract(${triggers.body}, '$.cancelAfter') > 0`
          )
        )
    )

  const independent = notExists(
    db
      .select({ id: parent.id })
      .from(parent)
      .innerJoin(child, eq(child.parentId, parent.id))
      .where(Where.waitsForChild(parent, child, other, serial(other)))
  )

  const canClaim = (jobs: Queries.Jobs) => [
    notExists(
      db
        .select({ queue: queues.queue })
        .from(queues)
        .where(and(eq(queues.space, space), eq(queues.queue, runs.queue)))
    ),
    not(replacing(runs)),
    notExists(
      db
        .select({ id: other.id })
        .from(other)
        .where(Where.blocksChild(other, runs, replacing(other)))
    ),
    notExists(
      db
        .select({ id: other.id })
        .from(other)
        .where(Where.blocks(other, runs, jobs, independent))
    ),
    notExists(
      db
        .select({ id: other.id })
        .from(other)
        .where(Where.precedesTrigger(other, runs, serial(runs)))
    )
  ]

  const enabled = (jobs: Queries.Jobs) =>
    [
      ...canClaim(jobs),
      notExists(
        db
          .select({ id: requirements.id })
          .from(requirements)
          .innerJoin(meters, and(eq(meters.space, requirements.space), eq(meters.id, requirements.meter)))
          .where(Where.saturated(runs, requirements, meters))
      )
    ] as const

  const unpinned = notExists(
    db
      .select({ id: signals.id })
      .from(signals)
      .where(and(eq(signals.space, space), eq(signals.id, runs.id)))
  )

  const earliest = (
    jobs: Queries.Jobs,
    at: typeof runs.leaseUntil | typeof runs.availableAt,
    condition?: SQL
  ) =>
    db
      .select({ at })
      .from(runs)
      .where(
        and(
          eq(runs.space, space),
          Where.catalog(runs, jobs),
          Where.unfinished(runs),
          isNotNull(at),
          condition
        )
      )
      .orderBy(asc(at))
      .limit(1)
      .pipe(
        Wire.rows(Wire.time),
        Effect.map((rows) => rows[0]?.at ?? null)
      )

  const scheduled = (jobs: Queries.Jobs) =>
    and(
      eq(triggers.space, space),
      Where.catalog(triggers, jobs),
      eq(triggers.paused, false),
      isNotNull(triggers.due)
    )

  // The driver serializes writes with BEGIN IMMEDIATE or the object's storage transaction.
  return {
    exists: (address) =>
      db
        .select({ id: runs.id })
        .from(runs)
        .where(and(Where.address(runs, space, address.id), Where.same(runs, address)))
        .pipe(
          Wire.read,
          Effect.map((rows) => rows.length === 1)
        ),
    sample: (after, limit, queue) =>
      db
        .select({
          sequence,
          name: runs.name,
          version: runs.version,
          state: runs.state,
          availableAt: runs.availableAt,
          deadline: runs.deadline,
          leaseUntil: runs.leaseUntil,
          pausedQueue: queues.queue,
          signal: signals.id
        })
        .from(runs)
        .leftJoin(queues, and(eq(queues.space, runs.space), eq(queues.queue, runs.queue)))
        .leftJoin(signals, and(eq(signals.space, runs.space), eq(signals.id, runs.id)))
        .where(Where.diagnostic(runs, signals.id, space, after, queue))
        .orderBy(asc(sequence))
        .limit(limit)
        .pipe(Wire.rows(Sample)),
    find: (search) =>
      db
        .select(selection)
        .from(runs)
        .where(Where.search(runs, space, search, enabled, unpinned))
        .orderBy(...Where.order(runs, search))
        .limit(search.limit)
        .pipe(Wire.rows(Wire.entry)),
    canClaim: (id, jobs) =>
      db
        .select({ id: runs.id })
        .from(runs)
        .where(and(Where.address(runs, space, id), ...canClaim(jobs)))
        .pipe(
          Wire.read,
          Effect.map((rows) => rows.length === 1)
        ),
    insert: Effect.fnUntraced(function* (value, input) {
      const encoded = yield* Wire.encodeRow(value)

      return yield* Wire.returned(
        db
          .insert(runs)
          .values({ ...encoded, ...input, space })
          .onConflictDoNothing()
          .returning({ id: runs.id })
      )
    }),
    update: Effect.fnUntraced(function* (previous, value, fence) {
      const encoded = yield* Wire.encodeRow(value)

      const updated = yield* Wire.returned(
        db
          .update(runs)
          .set(encoded)
          .where(Where.write(runs, space, previous, fence))
          .returning({ id: runs.id })
      )

      yield* Boolean.match(updated && !previous.routed && value.routed, {
        onFalse: () => Effect.void,
        onTrue: () => {
          const limits = Wire.requirements(space, value)

          return Array.match(limits, {
            onEmpty: () => Effect.void,
            onNonEmpty: (values) =>
              db
                .insert(requirements)
                .values(values)
                .returning({ written: sql`1` })
                .pipe(Wire.requireRows(values.length))
          })
        }
      })

      return updated
    }),
    members: (parentId) =>
      db
        .select({ id: runs.id, position: runs.position, state: runs.state, cleanupAt: runs.cleanupAt })
        .from(runs)
        .where(and(eq(runs.space, space), eq(runs.parentId, parentId)))
        .orderBy(asc(runs.position))
        .limit(1_001)
        .pipe(Wire.rows(Queries.Member)),
    remove: Effect.fnUntraced(function* (value) {
      // Some application-owned SQLite connections disable foreign keys. Delete dependent
      // records explicitly so cleanup has the same result with or without FK enforcement.
      const family = and(eq(runs.space, space), eq(runs.parentId, value.id))
      const ids = db.select({ id: runs.id }).from(runs).where(family)

      yield* db
        .delete(requirements)
        .where(and(eq(requirements.space, space), inArray(requirements.id, ids)))
        .pipe(Wire.write)

      yield* db
        .delete(requirements)
        .where(Where.address(requirements, space, value.id))
        .pipe(Wire.write)

      yield* db
        .delete(events)
        .where(and(eq(events.space, space), inArray(events.id, ids)))
        .pipe(Wire.write)

      yield* db
        .delete(events)
        .where(Where.address(events, space, value.id))
        .pipe(Wire.write)

      yield* db.delete(runs).where(family).pipe(Wire.write)

      return yield* Wire.returned(
        db
          .delete(runs)
          .where(and(Where.address(runs, space, value.id), eq(runs.revision, value.revision)))
          .returning({ id: runs.id })
      )
    }),
    append: Effect.fnUntraced(function* (event) {
      const body = yield* Wire.encodeEvent(event)

      yield* db
        .insert(events)
        .values({ space, id: event.id, cursor: event.cursor, body })
        .returning({ written: sql`1` })
        .pipe(Wire.requireRows(1))
    }),
    events: (id, after, limit) =>
      db
        .select()
        .from(events)
        .where(and(Where.address(events, space, id), gt(events.cursor, after)))
        .orderBy(asc(events.cursor))
        .limit(limit)
        .pipe(
          Wire.rows(Wire.event),
          Effect.map((rows) => Array.map(rows, (row) => row.body))
        ),
    pause: (queue, paused) =>
      Boolean.match(paused, {
        onTrue: () =>
          db.insert(queues).values({ space, queue }).onConflictDoNothing().pipe(Wire.write, Effect.asVoid),
        onFalse: () =>
          db
            .delete(queues)
            .where(and(eq(queues.space, space), eq(queues.queue, queue)))
            .pipe(Wire.write, Effect.asVoid)
      }),
    isPaused: (queue) =>
      db
        .select({ queue: queues.queue })
        .from(queues)
        .where(and(eq(queues.space, space), eq(queues.queue, queue)))
        .limit(1)
        .pipe(
          Wire.read,
          Effect.map((rows) => rows.length !== 0)
        ),
    reserve: (request) =>
      Wire.returned(
        db
          .insert(operations)
          .values({ space, id: request.key, target: request.target })
          .onConflictDoNothing()
          .returning({ id: operations.id })
      ),
    record: Effect.fnUntraced(function* (receipt) {
      const body = yield* Wire.encodeOperation(receipt)

      return yield* Wire.returned(
        db
          .update(operations)
          .set({ body })
          .where(and(Where.address(operations, space, receipt.request.key), isNull(operations.body)))
          .returning({ id: operations.id })
      )
    }),
    receipt: (key) =>
      db
        .select()
        .from(operations)
        .where(Where.address(operations, space, key))
        .limit(1)
        .pipe(
          Wire.rows(Wire.operation),
          Effect.map((rows) => rows[0]?.body)
        ),
    history: (target, after, limit) =>
      db
        .select()
        .from(operations)
        .where(
          and(
            eq(operations.space, space),
            gt(operations.sequence, after),
            Where.optional(target, (value) => eq(operations.target, value))
          )
        )
        .orderBy(asc(operations.sequence))
        .limit(limit)
        .pipe(Wire.rows(Wire.operation)),
    meter: Effect.fnUntraced(function* (initial) {
      const [meter] = yield* db
        .select()
        .from(meters)
        .where(Where.address(meters, space, initial.id))
        .pipe(Wire.rows(Queries.Meter))

      return meter ?? initial
    }),
    saveMeter: (meter) =>
      db
        .insert(meters)
        .values({ ...meter, space })
        .onConflictDoUpdate({ target: [meters.space, meters.id], set: meter })
        .returning({ written: sql`1` })
        .pipe(Wire.requireRows(1)),
    pruneMeters: (time, limit) =>
      db
        .delete(meters)
        .where(
          and(
            eq(meters.space, space),
            inArray(
              meters.id,
              db
                .select({ id: meters.id })
                .from(meters)
                .where(and(eq(meters.space, space), lte(meters.staleAt, time)))
                .limit(limit)
            )
          )
        )
        .pipe(Wire.write, Effect.asVoid),
    retainedCount: (id, job) =>
      db
        .select({ total: count() })
        .from(runs)
        .where(and(eq(runs.space, space), eq(runs.triggerId, id), Where.same(runs, job)))
        .pipe(Wire.count),
    trigger: (id) =>
      db
        .select()
        .from(triggers)
        .where(Where.address(triggers, space, id))
        .pipe(
          Wire.rows(Wire.schedule),
          Effect.map((rows) => rows[0]?.body)
        ),
    saveTrigger: Effect.fnUntraced(function* (record, insert) {
      const { id, job } = record.definition
      const body = yield* Wire.encodeTrigger(record)

      const values = {
        space,
        id,
        name: job.name,
        version: job.version,
        due: record.due,
        paused: record.paused,
        body
      }

      return yield* Wire.returned(
        Boolean.match(insert, {
          onTrue: () =>
            db.insert(triggers).values(values).onConflictDoNothing().returning({ id: triggers.id }),
          onFalse: () =>
            db
              .update(triggers)
              .set(values)
              .where(Where.address(triggers, space, id))
              .returning({ id: triggers.id })
        })
      )
    }),
    deleteTrigger: (id) =>
      db
        .delete(triggers)
        .where(Where.address(triggers, space, id))
        .returning({ written: sql`1` })
        .pipe(Wire.requireRows(1)),
    dueTriggers: (jobs, time, limit) =>
      db
        .select()
        .from(triggers)
        .where(and(scheduled(jobs), lte(triggers.due, time)))
        .orderBy(asc(triggers.due), asc(triggers.id))
        .limit(limit)
        .pipe(
          Wire.rows(Wire.schedule),
          Effect.map((rows) => Array.map(rows, (row) => row.body))
        ),
    wakeUp: (jobs) =>
      Effect.all([
        earliest(jobs, runs.leaseUntil),
        earliest(jobs, runs.deadline, Where.recoverable(runs)),
        earliest(jobs, runs.createdAt, eq(runs.routed, false)),
        earliest(jobs, runs.availableAt, and(eq(runs.routed, true), Where.ready(runs), ...enabled(jobs))),
        db
          .select({ at: triggers.due })
          .from(triggers)
          .where(scheduled(jobs))
          .orderBy(asc(triggers.due))
          .limit(1)
          .pipe(
            Wire.rows(Wire.time),
            Effect.map((rows) => rows[0]?.at ?? null)
          )
      ]).pipe(Effect.map(Wire.earliest)),
    notify: (value) =>
      db
        .insert(signals)
        .values({ ...value, space })
        .returning({ written: sql`1` })
        .pipe(Wire.requireRows(1)),
    notifications: (limit, after) =>
      db
        .select()
        .from(signals)
        .where(
          and(
            eq(signals.space, space),
            Where.optional(after, (value) => gt(signals.id, value))
          )
        )
        .orderBy(asc(signals.id))
        .limit(limit)
        .pipe(Wire.rows(Wire.notification)),
    acknowledge: (value) =>
      db
        .delete(signals)
        .where(and(Where.address(signals, space, value.id), eq(signals.token, value.token)))
        .pipe(Wire.write, Effect.asVoid)
  }
}

export const make = (db: Database, options: Connection.Options = {}) => Connection.make(db, options, queries)
export const layer = (db: Database, options?: Connection.Options) => Layer.effect(Store, make(db, options))
