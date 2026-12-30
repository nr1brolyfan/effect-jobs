/** Drizzle's bundled Effect PostgreSQL driver. The caller supplies and owns the database. */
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
  or,
  sql,
  type SQL
} from "drizzle-orm"
import { alias } from "drizzle-orm/pg-core"
import type { EffectPostgresDatabase } from "drizzle-orm/postgres/effect"
import * as Array from "effect/Array"
import * as Boolean from "effect/Boolean"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { Sample } from "./core/Diagnostics.ts"
import { Store } from "./core/Store.ts"
import * as Connection from "./drizzle/Connection.ts"
import * as Migration from "./drizzle/Migration.ts"
import {
  events,
  meters,
  operations,
  queues,
  requirements,
  runs,
  signals,
  triggers
} from "./drizzle/PostgresTables.ts"
import * as Where from "./drizzle/Predicates.ts"
import * as Wire from "./drizzle/Wire.ts"
import * as Queries from "./storage/Queries.ts"

export type { Options } from "./drizzle/Connection.ts"
export type Database = Pick<EffectPostgresDatabase, "select" | "insert" | "update" | "delete"> &
  Connection.Database
export const migration = Migration.migration("postgres")

const { sequence, json, projection, owner, generation, ...row } = getColumns(runs)
const selection = { sequence, row, owner, generation, input: { json, projection } }

const queries = (db: Database, space: string): Queries.Service => {
  const other = alias(runs, "other")
  const parent = alias(runs, "parent")
  const child = alias(runs, "child")
  const serial = (t: typeof runs | typeof other) => sql`${t.details}::json ->> 'serialTrigger' = 'true'`

  const replacing = (t: typeof runs | typeof other) =>
    exists(
      db
        .select({ id: triggers.id })
        .from(triggers)
        .where(
          and(
            eq(triggers.space, t.space),
            eq(triggers.id, t.triggerId),
            sql`(${triggers.body}::json ->> 'cancelAfter')::bigint > 0`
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
    // Outer null guards let PostgreSQL skip unrelated lookups before LIMIT.
    // A child's parent may be replacing even when the child has no trigger.
    or(
      isNull(runs.parentId),
      notExists(
        db
          .select({ id: other.id })
          .from(other)
          .where(Where.blocksChild(other, runs, replacing(other)))
      )
    ),
    or(
      isNull(runs.triggerId),
      and(
        not(replacing(runs)),
        notExists(
          db
            .select({ id: other.id })
            .from(other)
            .where(Where.precedesTrigger(other, runs, serial(runs)))
        )
      )
    ),
    or(
      isNull(runs.fifoKey),
      notExists(
        db
          .select({ id: other.id })
          .from(other)
          .where(Where.blocks(other, runs, jobs, independent))
      )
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
    find: (search) => {
      const request = db
        .select(selection)
        .from(runs)
        .where(Where.search(runs, space, search, enabled, unpinned))
        // Sequence is non-null. Match the routing index's distinct ordering so
        // a small LIMIT cannot favor scanning the primary key through retained history.
        .orderBy(
          ...Boolean.match(search.unrouted ?? false, {
            onTrue: () => [sql`${sequence} asc nulls first`],
            onFalse: () => Where.order(runs, search)
          })
        )
        .limit(search.limit)

      return Wire.entries(
        Boolean.match(search.lock !== undefined, {
          onTrue: () =>
            request.for(
              "update",
              Boolean.match(search.lock === "skip", {
                onTrue: () => ({ skipLocked: true }),
                onFalse: () => ({})
              })
            ),
          onFalse: () => request
        })
      )
    },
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
        .for("update")
        .pipe(Wire.rows(Queries.Member)),
    remove: (value) =>
      Wire.returned(
        db
          .delete(runs)
          .where(and(Where.address(runs, space, value.id), eq(runs.revision, value.revision)))
          .returning({ id: runs.id })
      ),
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
      yield* db
        .insert(meters)
        .values({ ...initial, space })
        .onConflictDoNothing()
        .pipe(Wire.write)

      const [meter] = yield* db
        .select()
        .from(meters)
        .where(Where.address(meters, space, initial.id))
        .for("update")
        .pipe(Wire.rows(Queries.Meter))

      return meter ?? (yield* Queries.writeError())
    }),
    saveMeter: (meter) =>
      db
        .update(meters)
        .set(meter)
        .where(Where.address(meters, space, meter.id))
        .returning({ written: sql`1` })
        .pipe(Wire.requireRows(1)),
    pruneMeters: Effect.fnUntraced(function* (time, limit) {
      const expired = yield* db
        .select({ id: meters.id })
        .from(meters)
        .where(and(eq(meters.space, space), lte(meters.staleAt, time)))
        .orderBy(asc(meters.id))
        .limit(limit)
        .for("update", { skipLocked: true })
        .pipe(Wire.read)

      yield* Array.match(expired, {
        onEmpty: () => Effect.void,
        onNonEmpty: (rows) =>
          db
            .delete(meters)
            .where(
              and(
                eq(meters.space, space),
                inArray(
                  meters.id,
                  Array.map(rows, (row) => row.id)
                ),
                lte(meters.staleAt, time)
              )
            )
            .pipe(Wire.write, Effect.asVoid)
      })
    }),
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
        .for("update")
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
        .for("update", { skipLocked: true })
        .pipe(
          Wire.rows(Wire.schedule),
          Effect.map((rows) => Array.map(rows, (row) => row.body))
        ),
    wakeUp: (jobs) =>
      Effect.all([
        earliest(jobs, runs.leaseUntil),
        earliest(jobs, runs.deadline, Where.recoverable(runs)),
        earliest(jobs, runs.createdAt, Where.unrouted(runs)),
        earliest(jobs, runs.availableAt, and(Where.routedReady(runs), ...enabled(jobs))),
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
