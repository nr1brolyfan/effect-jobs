import { beforeAll, assert, expect, it } from "@effect/vitest"
import { and, eq, lte, sql } from "drizzle-orm"
import { boolean, integer, pgTable, text } from "drizzle-orm/pg-core"
import * as Pg from "drizzle-orm/postgres/effect"
import * as A from "effect/Array"
import * as Boolean from "effect/Boolean"
import * as Cause from "effect/Cause"
import * as Clock from "effect/Clock"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Layer from "effect/Layer"
import * as MutableRef from "effect/MutableRef"
import * as Num from "effect/Number"
import * as Option from "effect/Option"
import * as Ref from "effect/Ref"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import * as TestClock from "effect/testing/TestClock"
import { clock, events, meters, operations, runs } from "../../src/drizzle/PostgresTables.ts"
import { Job, Jobs, Policy } from "../../src/index.ts"
import * as Postgres from "../../src/Postgres.ts"
import * as Fixture from "../postgresql/Fixture.ts"
import * as CommitLoss from "./CommitLoss.ts"
import type * as Database from "./Database.ts"
import * as RequiredWrites from "./RequiredWrites.ts"
import * as Storage from "./Storage.ts"
import * as Transactions from "./Transactions.ts"

const orders = pgTable("orders", { id: integer("id").primaryKey(), note: text("note").notNull() })

const receipts = pgTable("receipts", {
  space: text("space").notNull(),
  run: text("run_id").notNull(),
  expired: boolean("expired").notNull()
})

const Send = Job.make("Send", { input: Schema.Int, success: Schema.String })
const handler = Send.handle((id) => Effect.succeed(`sent:${id}`))
const current = MutableRef.make<ReturnType<typeof Database.postgres> | undefined>(undefined)

const databaseUrl = () => {
  const instance = MutableRef.get(current)
  assert.isDefined(instance)

  return instance.url
}

const withDatabase = <A, E, R>(body: Effect.Effect<A, E, R>) =>
  Effect.provide(body, Pg.DrizzlePostgresClient.layer({ url: databaseUrl() }))

beforeAll(() =>
  Effect.gen(function* () {
    const instance = yield* Fixture.database
    MutableRef.set(current, instance)
    yield* Fixture.wait(instance)

    yield* withDatabase(
      Effect.gen(function* () {
        const db = yield* Pg.makeWithDefaults()

        yield* db.transaction((tx) =>
          Effect.gen(function* () {
            // oxlint-disable-next-line effect-jobs/no-raw-sql -- Apply the registered migration statements byte for byte.
            yield* Effect.forEach(Postgres.migration, (statement) => tx.execute(sql.raw(statement)), {
              discard: true
            })

            // oxlint-disable-next-line effect-jobs/no-raw-sql -- Install the orders table with application-owned DDL.
            yield* tx.execute(sql`create table orders (id integer primary key, note text not null)`)

            // oxlint-disable-next-line effect-jobs/no-raw-sql -- PostgreSQL requires a trigger function to suppress a row write.
            yield* tx.execute(sql`create function omit_write() returns trigger
              language plpgsql as $$ begin return null; end $$`)

            // oxlint-disable-next-line effect-jobs/no-raw-sql -- Install the receipts table with application-owned DDL.
            yield* tx.execute(sql`create table receipts (
              space text not null, run_id text not null, expired boolean not null,
              primary key (space, run_id), foreign key (space, run_id) references ej_runs(space, id)
            )`)
          })
        )
      })
    )
  })
)

RequiredWrites.suite(
  ({ table, action, when }, test) =>
    withDatabase(
      Effect.gen(function* () {
        const db = yield* Pg.makeWithDefaults()
        const namespace = `omit-${table}-${action}`
        const layer = RequiredWrites.provide(Postgres.layer(db, { namespace }))

        // oxlint-disable-next-line effect-jobs/no-raw-sql -- Trigger events require a keyword from the fixed fault matrix.
        const event = sql.raw(action)
        // oxlint-disable-next-line effect-jobs/no-raw-sql -- The trigger predicate is fixed by the test and cannot use bind parameters.
        const predicate = sql.raw(when ?? "true")

        // oxlint-disable-next-line effect-jobs/no-raw-sql -- Simulate a skipped write with a database trigger.
        yield* db.execute(sql`create trigger omit before ${event} on ${sql.identifier(table)}
          for each row when (${predicate}) execute function omit_write()`)

        yield* Effect.provide(test, layer).pipe(
          // oxlint-disable-next-line effect-jobs/no-raw-sql -- Remove the fault injection trigger before the next test.
          Effect.ensuring(db.execute(sql`drop trigger omit on ${sql.identifier(table)}`).pipe(Effect.orDie))
        )
      })
    ),
  "update"
)

Storage.suite((namespace, test, cleanup) =>
  withDatabase(
    Effect.flatMap(Pg.makeWithDefaults(), (db) =>
      Effect.provide(
        test,
        Storage.provide(
          Postgres.layer(db, {
            namespace,
            ...Option.match(Option.fromNullishOr(cleanup), {
              onNone: () => ({}),
              onSome: (cleanup) => ({ cleanup })
            })
          })
        )
      )
    )
  )
)

it.live("keeps PostgreSQL domain writes and jobs atomic across overlapping savepoints", () =>
  withDatabase(
    Effect.gen(function* () {
      const db = yield* Pg.makeWithDefaults()
      const submit = Send.submit(-1)

      const layer = Layer.merge(Jobs.client(Send), Jobs.Admin.layer).pipe(
        Layer.provide(Postgres.layer(db, { namespace: "overlap" }))
      )

      yield* Transactions.verify(
        db.insert(orders).values({ id: -1, note: "overlap" }),
        submit,
        db.transaction(() => Effect.ignore(submit))
      ).pipe(Effect.provide(layer))

      yield* withDatabase(
        Effect.gen(function* () {
          const independent = yield* Pg.makeWithDefaults()
          expect(yield* independent.select().from(orders).where(eq(orders.id, -1))).toEqual([])
          expect(yield* independent.select().from(runs).where(eq(runs.space, "overlap"))).toEqual([])
        })
      )
    })
  )
)

it.live("joins Drizzle application writes and submissions on one connection and enforces rollback-only", () =>
  withDatabase(
    Effect.gen(function* () {
      const db = yield* Pg.makeWithDefaults()

      const layer = Layer.mergeAll(Jobs.client(Send), Jobs.worker(handler), Jobs.Admin.layer).pipe(
        Layer.provide(Postgres.layer(db, { namespace: "orders" }))
      )

      const create = (id: number) =>
        Effect.gen(function* () {
          yield* db.insert(orders).values({ id, note: "created" })

          return yield* Send.submit(id, { key: "order" })
        })

      yield* Effect.gen(function* () {
        expect((yield* Effect.flip(Send.submit(1)))._tag).toBe("TransactionRequired")
        const handle = yield* Jobs.transaction(create(1))
        const repeat = yield* Jobs.transaction(Send.submit(1, { key: "order" }))
        expect(repeat.id).toBe(handle.id)
        const failure = yield* Effect.flip(Jobs.transaction(Effect.ignore(create(2))))
        expect(failure).toMatchObject({ _tag: "TransactionRequired", reason: "rollback-only" })

        const rollback = yield* Effect.flip(
          Jobs.transaction(
            Effect.gen(function* () {
              yield* db.insert(orders).values({ id: 3, note: "rollback" })
              yield* Send.submit(3)

              return yield* Effect.fail("business rollback" as const)
            })
          )
        )

        expect(rollback).toBe("business rollback")

        expect(yield* db.select().from(orders).where(lte(orders.id, 3))).toEqual([{ id: 1, note: "created" }])

        expect((yield* Jobs.drain()).started).toBe(1)
        expect(yield* handle.await).toBe("sent:1")

        expect(A.map(yield* Stream.runCollect(handle.events), (event) => event.state)).toEqual([
          "Queued",
          "Running",
          "Succeeded"
        ])

        const admin = yield* Jobs.Admin
        expect(yield* Stream.runCollect(admin.runs())).toHaveLength(1)
      }).pipe(Effect.provide(layer))
    })
  )
)

const connection = () => Pg.DrizzlePostgresClient.layer({ url: databaseUrl(), maxConnections: 1 })

const skewedWorker = Effect.fnUntraced(function* (
  namespace: string,
  id: string,
  now: number,
  wake: Postgres.Options["wake"] = () => Effect.void
) {
  const db = yield* Effect.provide(Pg.makeWithDefaults(), yield* Layer.build(connection()))
  const wall = yield* TestClock.make()
  // Keep the heartbeat and handler timeout independent of wall-clock jumps.
  const timers = yield* TestClock.make()
  const sleep: (typeof timers)["sleep"] = (duration) => timers.sleep(duration)

  const invocationClock: Clock.Clock = { ...wall, sleep }
  yield* wall.setTime(now)
  const entered = yield* Deferred.make<Job.Current["Service"]>()
  const finish = yield* Deferred.make<void>()

  const work = Send.handle(
    () =>
      Effect.gen(function* () {
        yield* Deferred.succeed(entered, yield* Job.Current)
        yield* Deferred.await(finish)

        return id
      }),
    { concurrency: 1, recoveryAttempts: 1 }
  )

  const heartbeat = 3_000
  const worker = Jobs.worker(work, { id, lease: 10_000, heartbeat })

  const services = yield* Layer.build(
    Layer.merge(Jobs.client(Send), worker).pipe(Layer.provideMerge(Postgres.layer(db, { namespace, wake })))
  )

  const run = <A, E, R>(body: Effect.Effect<A, E, R>) =>
    body.pipe(Effect.provide(services), Effect.provideService(Clock.Clock, invocationClock))

  const store = yield* run(Jobs.Store)

  const read = (id: string) => run(store.read(id))

  const finishRun = Effect.asVoid(Deferred.succeed(finish, undefined))

  return {
    wall,
    run,
    heartbeat: timers.adjust(heartbeat),
    drain: run(Jobs.drain({ limit: 1 })),
    recover: run(store.recover([Send], 1)),
    read,
    entered: Deferred.await(entered),
    finish: finishRun,
    permits: db.select({ used: meters.used }).from(meters).where(eq(meters.space, namespace))
  }
})

it.live("keeps a late PostgreSQL renewal and settlement when a skewed peer loses recovery", () =>
  Effect.gen(function* () {
    const staged = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    const namespace = "skew-owner"

    // Hold the renewal's row lock while the peer can still see the expired lease.
    const owner = yield* skewedWorker(namespace, "owner", 5_000, (at) =>
      Deferred.succeed(staged, undefined).pipe(
        Effect.andThen(Deferred.await(release)),
        Effect.when(Effect.succeed(at === 26_000)),
        Effect.asVoid
      )
    )

    const peer = yield* skewedWorker(namespace, "peer", 15_000)
    const handle = yield* owner.run(Jobs.transaction(Send.submit(1)))
    const first = yield* Effect.forkChild(owner.drain)
    yield* owner.entered
    yield* owner.wall.setTime(16_000)
    yield* owner.heartbeat
    yield* Deferred.await(staged)
    expect(yield* peer.run(handle.status)).toMatchObject({ leaseUntil: 15_000, revision: 2 })
    expect(yield* peer.recover).toBe(0)
    yield* Deferred.succeed(release, undefined)
    // The owner's single connection serializes this read behind the renewal commit.
    expect(yield* owner.run(handle.status)).toMatchObject({ leaseUntil: 26_000, revision: 2 })
    yield* peer.wall.setTime(25_999)
    expect(yield* peer.recover).toBe(0)
    yield* owner.wall.setTime(26_001)
    yield* owner.finish
    expect(yield* Fiber.join(first)).toMatchObject({ started: 1, settled: 1, recovered: 0 })
    yield* peer.wall.setTime(30_000)
    expect(yield* peer.recover).toBe(0)
    expect(yield* peer.run(handle.await)).toBe("owner")
    expect(yield* peer.permits).toEqual([{ used: 0 }])

    expect(yield* peer.run(Stream.runCollect(handle.events))).toMatchObject([
      { cursor: 1, action: "Submitted", at: 5_000 },
      { cursor: 2, action: "Claimed", at: 5_000 },
      { cursor: 3, action: "Settled", at: 26_001, state: "Succeeded" }
    ])
  }).pipe(Effect.timeout("10 seconds"))
)

it.live.each(["heartbeat", "settlement"] as const)(
  "fences a stale PostgreSQL %s after a skewed peer recovers and clocks move backward",
  (operation) =>
    Effect.gen(function* () {
      const namespace = `skew-${operation}`
      const owner = yield* skewedWorker(namespace, "owner", 5_000)
      const peer = yield* skewedWorker(namespace, "peer", 15_000)
      const handle = yield* owner.run(Jobs.transaction(Send.submit(1)))
      const first = yield* Effect.forkChild(owner.drain)
      const stale = yield* owner.entered
      yield* peer.wall.setTime(14_999)
      expect(yield* peer.drain).toMatchObject({ observedAt: 14_999, recovered: 0, started: 0 })
      yield* peer.wall.adjust(1)
      const second = yield* Effect.forkChild(peer.drain)
      expect(yield* peer.entered).toMatchObject({ id: handle.id, attempt: 2 })
      yield* owner.wall.setTime(4_000)
      const progress = stale.progress({ completed: 1, total: 1 })
      expect((yield* owner.run(Effect.flip(progress)))._tag).toBe("LeaseLost")

      yield* Boolean.match(operation === "heartbeat", {
        onTrue: () => owner.heartbeat,
        onFalse: () => owner.finish
      })

      expect(yield* Fiber.join(first)).toMatchObject({ started: 1, settled: 0 })
      expect(yield* owner.permits).toEqual([{ used: 1 }])

      expect(yield* owner.read(handle.id)).toMatchObject({
        state: "Running",
        revision: 4,
        leaseUntil: 25_000,
        details: { worker: "peer", generation: 2, attempt: 2, recoveries: 1, progress: null }
      })

      yield* peer.wall.setTime(6_000)
      yield* peer.finish
      expect(yield* Fiber.join(second)).toMatchObject({ started: 1, recovered: 1, settled: 1 })
      expect(yield* owner.run(handle.await)).toBe("peer")
      expect(yield* owner.permits).toEqual([{ used: 0 }])

      expect(yield* owner.run(Stream.runCollect(handle.events))).toMatchObject([
        { cursor: 1, action: "Submitted", at: 5_000, attempt: 0 },
        { cursor: 2, action: "Claimed", at: 5_000, attempt: 1 },
        { cursor: 3, action: "Recovered", at: 15_000, attempt: 1 },
        { cursor: 4, action: "Claimed", at: 15_000, attempt: 2 },
        { cursor: 5, action: "Settled", at: 6_000, attempt: 2, state: "Succeeded" }
      ])
    }).pipe(Effect.timeout("10 seconds"))
)

it.live(
  "proves session and XID identity, hides pending writes from an independent pool and rolls back with Drizzle",
  () =>
    withDatabase(
      Effect.gen(function* () {
        const db = yield* Pg.makeWithDefaults()

        yield* Effect.gen(function* () {
          const observer = yield* Pg.makeWithDefaults()
          const namespace = "visibility"
          const layer = Jobs.client(Send).pipe(Layer.provide(Postgres.layer(db, { namespace })))

          const identity = {
            // oxlint-disable-next-line effect-jobs/no-raw-sql -- Observe physical PostgreSQL session identity across transactions.
            pid: sql<number>`pg_backend_pid()`.mapWith(Number),
            // oxlint-disable-next-line effect-jobs/no-raw-sql -- Compare server transaction IDs across nested savepoints.
            xid: sql<string>`pg_current_xact_id()::text`
          }

          const written = observer.select({ id: runs.id }).from(runs).where(eq(runs.space, namespace))
          const business = observer.select().from(orders).where(eq(orders.id, 10))

          const create = Jobs.transaction(
            Effect.gen(function* () {
              const [order] = yield* db.insert(orders).values({ id: 10, note: "visible" }).returning(identity)
              const handle = yield* Send.submit(10)
              const [job] = yield* db.select(identity).from(runs).where(eq(runs.id, handle.id))
              expect(job).toEqual(order)
              expect(yield* written).toEqual([])
              expect(yield* business).toEqual([])
              const [other] = yield* observer.select(identity).from(clock)
              expect(other?.pid).not.toEqual(order?.pid)
              expect(other?.xid).not.toEqual(order?.xid)

              return handle.id
            })
          )

          const rollback = db.transaction(() => Effect.andThen(create, Effect.fail("abort")))
          expect(yield* Effect.flip(Effect.provide(rollback, layer))).toBe("abort")
          expect(yield* written).toEqual([])
          expect(yield* business).toEqual([])
          const id = yield* Effect.provide(create, layer)
          expect(yield* written).toEqual([{ id }])
          expect(yield* business).toEqual([{ id: 10, note: "visible" }])
        }).pipe(Effect.provide(connection()))
      })
    )
)

it.live(
  "refuses a second client at the same URL, an unguarded transaction and standalone inside a transaction",
  () =>
    withDatabase(
      Effect.gen(function* () {
        const db = yield* Pg.makeWithDefaults()
        const namespace = "ownership"
        const storage = Postgres.layer(db, { namespace })
        const joined = Jobs.client(Send).pipe(Layer.provide(storage))
        const standalone = Jobs.client(Send, { mode: "standalone" }).pipe(Layer.provide(storage))
        const raw = db.transaction(() => Effect.flip(Effect.provide(Send.submit(1), joined)))
        expect((yield* raw)._tag).toBe("TransactionRequired")
        const nested = db.transaction(() => Effect.flip(Effect.provide(Send.submit(2), standalone)))
        expect(yield* nested).toMatchObject({ _tag: "TransactionRequired", reason: "active" })

        const checked = Send.submit(3).pipe(Jobs.transaction({ verify: (run) => run.exists }))

        expect(yield* db.transaction(() => Effect.flip(Effect.provide(checked, joined)))).toMatchObject({
          _tag: "TransactionRequired",
          reason: "outermost"
        })

        yield* Effect.gen(function* () {
          const foreign = yield* Pg.makeWithDefaults()

          const wrong = yield* foreign.transaction(() =>
            Effect.flip(Effect.provide(Jobs.transaction(Send.submit(3)), joined))
          )

          expect(wrong).toMatchObject({ _tag: "TransactionRequired", reason: "active" })

          const forbidden = yield* foreign.transaction(() =>
            Effect.flip(Effect.provide(Send.submit(4), standalone))
          )

          expect(forbidden._tag).toBe("TransactionRequired")
        }).pipe(Effect.provide(connection()))

        expect(yield* db.select().from(runs).where(eq(runs.space, namespace))).toEqual([])
        expect((yield* Effect.provide(Send.submit(5), standalone)).id).toBeTruthy()
      })
    )
)

it.live("locks runs before domain receipts and keeps both deletes atomic across a competing sweep", () =>
  withDatabase(
    Effect.gen(function* () {
      const db = yield* Pg.makeWithDefaults()
      const namespace = "protected"
      const staged = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const abort = yield* Ref.make(true)

      const invalid = () =>
        new Jobs.StorageError({ operation: "write", outcome: "NotCommitted", reason: "Other" })

      const cleanup: Jobs.Cleanup = Effect.fnUntraced(function* (candidate) {
        const where = and(eq(receipts.space, namespace), eq(receipts.run, candidate.root.id))

        const [receipt] = yield* db
          .select()
          .from(receipts)
          .where(where)
          .for("update")
          .pipe(Effect.mapError(invalid))

        return yield* Boolean.match(!!receipt?.expired, {
          onFalse: () => Effect.succeed("retain" as const),
          onTrue: () =>
            Effect.gen(function* () {
              yield* db.delete(receipts).where(where).pipe(Effect.mapError(invalid))

              yield* Effect.gen(function* () {
                yield* Deferred.succeed(staged, undefined)
                yield* Deferred.await(release)

                return yield* invalid()
              }).pipe(Effect.when(Ref.get(abort)))

              return "release" as const
            })
        })
      })

      const work = Send.handle((value) => Effect.succeed(String(value)), { retention: { success: 0 } })

      const layer = Layer.mergeAll(Jobs.client(Send), Jobs.worker(work), Jobs.Admin.layer).pipe(
        Layer.provide(Postgres.layer(db, { namespace, cleanup }))
      )

      yield* Effect.gen(function* () {
        const admin = yield* Jobs.Admin
        const submit = Send.submit(1, { key: "order:1" })

        const run = yield* Jobs.transaction(
          Effect.gen(function* () {
            const run = yield* submit
            yield* db.insert(receipts).values({ space: namespace, run: run.id, expired: false })

            return run
          })
        )

        const visible = db.select().from(receipts).where(eq(receipts.run, run.id))
        yield* Jobs.drain()
        const sweep = admin.cleanup({ limit: 5 })
        expect((yield* sweep).retained).toBe(1)
        yield* db.update(receipts).set({ expired: true }).where(eq(receipts.run, run.id))
        const failed = yield* Effect.forkChild(Effect.flip(sweep))
        yield* Deferred.await(staged)
        expect(yield* visible).toHaveLength(1)
        expect((yield* run.status)._tag).toBe("Succeeded")
        expect(yield* sweep).toEqual({ removed: 0, retained: 0, next: null })
        const replay = yield* Effect.forkChild(Jobs.transaction(submit))
        yield* Deferred.succeed(release, undefined)
        expect((yield* Fiber.join(failed))._tag).toBe("StorageError")
        expect((yield* Fiber.join(replay)).id).toBe(run.id)
        expect(yield* visible).toHaveLength(1)
        yield* Ref.set(abort, false)
        expect((yield* sweep).removed).toBe(1)
        expect(yield* visible).toEqual([])
        expect((yield* Effect.flip(run.status))._tag).toBe("NotFound")
        expect((yield* Jobs.transaction(submit)).id).not.toBe(run.id)
      }).pipe(Effect.provide(layer))
    })
  )
)

it.live("skips a contended claim without blocking a ready peer or stealing a lease", () =>
  withDatabase(
    Effect.gen(function* () {
      const db = yield* Pg.makeWithDefaults()

      const layer = Layer.merge(Jobs.client(Send), Jobs.worker(handler)).pipe(
        Layer.provideMerge(Postgres.layer(db, { namespace: "locks" }))
      )

      yield* Effect.gen(function* () {
        const first = yield* Jobs.transaction(Send.submit(1, { priority: 10 }))
        const second = yield* Jobs.transaction(Send.submit(2))
        const storage = yield* Jobs.Store
        const execution = yield* Policy.resolve("Send@1", {})
        const pending = yield* storage.pendingRoutes([Send], 2)

        yield* Effect.forEach(
          pending,
          Effect.fnUntraced(function* (entry) {
            yield* storage.route(entry, yield* execution.forInput(1))
          }),
          { discard: true }
        )

        const locked = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()

        const holder = yield* Effect.forkChild(
          db.transaction((tx) =>
            Effect.gen(function* () {
              yield* tx.select().from(runs).where(eq(runs.id, first.id)).for("update")
              yield* Deferred.succeed(locked, undefined)
              yield* Deferred.await(release)
            })
          )
        )

        yield* Deferred.await(locked)
        const report = yield* Jobs.drain({ limit: 1 }).pipe(Effect.timeout(3000))
        expect(report.started).toBe(1)
        expect((yield* first.status)._tag).toBe("Queued")
        expect((yield* second.status)._tag).toBe("Succeeded")
        yield* Deferred.succeed(release, undefined)
        yield* Fiber.join(holder)
        expect((yield* Jobs.drain()).started).toBe(1)
        expect(yield* first.await).toBe("sent:1")
      }).pipe(Effect.provide(layer))
    })
  )
)

it.live(
  "competes with four worker instances, enforces one keyed limit across replicas and isolates namespaces",
  () =>
    withDatabase(
      Effect.gen(function* () {
        const db = yield* Pg.makeWithDefaults()
        const numbers = Array.from({ length: 60 }, (_, i) => i)

        const activity = yield* Ref.make<{
          observed: ReadonlyArray<number>
          active: number
          maximum: number
        }>({ observed: [], active: 0, maximum: 0 })

        const bounded = Send.handle(
          Effect.fnUntraced(function* (n) {
            yield* Ref.update(activity, ({ observed, active, maximum }) => ({
              observed: A.append(observed, n),
              active: active + 1,
              maximum: Math.max(maximum, active + 1)
            }))

            yield* Effect.sleep(10)
            yield* Ref.update(activity, (state) => ({ ...state, active: state.active - 1 }))

            return String(n)
          }),
          { concurrency: { limit: 4, key: () => "shared" } }
        )

        const layer = (namespace: string) =>
          Jobs.client(Send).pipe(Layer.provide(Postgres.layer(db, { namespace })))

        const peer = yield* Effect.provide(
          Jobs.transaction(Send.submit(42, { key: "shared" })),
          layer("peer")
        )

        const namespace = "replicas"

        const handles = yield* Effect.provide(
          Jobs.transaction(
            Effect.forEach(numbers, (n) =>
              Send.submit(n, {
                key: Boolean.match(n === 42, { onTrue: () => "shared", onFalse: () => String(n) })
              })
            )
          ),
          layer(namespace)
        )

        assert.isDefined(handles[42])
        expect(handles[42].id).not.toBe(peer.id)

        const compete = Effect.gen(function* () {
          const replica = yield* Pg.makeWithDefaults()

          const worker = Jobs.worker(bounded, { capacity: 4 }).pipe(
            Layer.provide(Postgres.layer(replica, { namespace }))
          )

          yield* Effect.provide(Jobs.drain({ limit: 20 }), worker)
        }).pipe(Effect.provide(Pg.DrizzlePostgresClient.layer({ url: databaseUrl(), maxConnections: 4 })))

        yield* Effect.all([compete, compete, compete, compete], { concurrency: 4 })
        const finish = Jobs.worker(bounded).pipe(Layer.provide(Postgres.layer(db, { namespace })))
        yield* Effect.provide(Jobs.drain({ limit: 60 }), finish)
        const { observed, maximum } = yield* Ref.get(activity)
        expect(A.sort(observed, Num.Order)).toEqual(numbers)
        expect(maximum).toBeLessThanOrEqual(4)
        expect((yield* Effect.provide(peer.status, layer("peer")))._tag).toBe("Queued")

        const history = yield* db
          .select()
          .from(events)
          .where(and(eq(events.space, namespace), eq(events.cursor, 2)))

        expect(history).toHaveLength(numbers.length)
      })
    )
)

const activity = pgTable("pg_stat_activity", {
  pid: integer("pid").notNull(),
  state: text("state"),
  wait: text("wait_event")
})

it.live("preserves the original error and poisons an outer boundary after a failed savepoint rollback", () =>
  withDatabase(
    Effect.gen(function* () {
      const db = yield* Pg.makeWithDefaults()
      const namespace = "savepoint-control"
      const layer = Jobs.client(Send).pipe(Layer.provide(Postgres.layer(db, { namespace })))

      const outer = Jobs.transaction(
        Effect.gen(function* () {
          yield* Send.submit(1)

          const failed = yield* Effect.exit(
            Jobs.transaction(
              Effect.gen(function* () {
                yield* Send.submit(2)
                // Force a real transaction-control error at the pinned driver's boundary.
                // oxlint-disable-next-line effect-jobs/no-raw-sql -- Invalidate the driver savepoint to exercise rollback failure handling.
                yield* db.execute(sql`release savepoint effect_sql_1`)

                return yield* Effect.fail("inner error" as const)
              })
            )
          )

          assert(Exit.isFailure(failed), "Expected the inner transaction to fail")
          expect(Cause.hasDies(failed.cause)).toBe(false)
          const errors = A.map(A.filter(failed.cause.reasons, Cause.isFailReason), (reason) => reason.error)

          expect(errors).toEqual([
            "inner error",
            expect.objectContaining({ _tag: "StorageError", outcome: "Unknown" })
          ])
        })
      )

      expect(yield* Effect.flip(outer.pipe(Effect.provide(layer)))).toMatchObject({
        reason: "rollback-only"
      })

      expect(yield* db.select().from(runs).where(eq(runs.space, namespace))).toEqual([])

      // oxlint-disable-next-line effect-jobs/no-raw-sql -- Invalidate the driver savepoint to exercise rollback failure handling.
      yield* Transactions.interruptedRollback(db.execute(sql`release savepoint effect_sql_1`)).pipe(
        Effect.provide(layer)
      )
    })
  )
)

it.live("cancels a witnessed query, preserves the rollback failure on session loss and reuses the pool", () =>
  withDatabase(
    Effect.gen(function* () {
      const observer = yield* Pg.makeWithDefaults()
      const namespace = "interruption"
      const business = observer.select().from(orders).where(eq(orders.id, 20))
      const jobs = observer.select().from(runs).where(eq(runs.space, namespace))

      yield* Effect.gen(function* () {
        const db = yield* Pg.makeWithDefaults()

        const created = Effect.gen(function* () {
          const [session] = yield* db
            .insert(orders)
            .values({ id: 20, note: "test" })
            .returning({
              // oxlint-disable-next-line effect-jobs/no-raw-sql -- Observe physical PostgreSQL session identity across transactions.
              pid: sql<number>`pg_backend_pid()`.mapWith(Number)
            })

          yield* Send.submit(20)

          assert.isDefined(session)

          return session.pid
        })

        const waitFor = (pid: number, wait: boolean) =>
          observer
            .select()
            .from(activity)
            .where(eq(activity.pid, pid))
            .pipe(
              Effect.repeat({
                until: (rows) =>
                  Boolean.match(wait, {
                    onTrue: () => rows[0]?.wait === "PgSleep",
                    onFalse: () => rows.length === 0
                  }),
                schedule: Schedule.spaced(20)
              }),
              Effect.timeout(5000)
            )

        const layer = Jobs.client(Send).pipe(Layer.provide(Postgres.layer(db, { namespace })))

        yield* Effect.gen(function* () {
          const entered = yield* Deferred.make<number>()

          const fiber = yield* Effect.forkChild(
            Jobs.transaction(
              Effect.gen(function* () {
                const pid = yield* created
                yield* Deferred.succeed(entered, pid)
                // oxlint-disable-next-line effect-jobs/no-raw-sql -- Block a live server query until the client interrupts it.
                yield* db.select({ wait: sql`pg_sleep(20)` }).from(clock)
              })
            )
          )

          const pid = yield* Deferred.await(entered)
          yield* waitFor(pid, true)
          expect(yield* jobs).toEqual([])
          expect(yield* business).toEqual([])
          yield* Fiber.interrupt(fiber).pipe(Effect.timeout(5000))
          expect(Exit.isFailure(yield* Fiber.await(fiber))).toBe(true)

          const lost = yield* Effect.exit(
            Jobs.transaction(
              Effect.gen(function* () {
                const next = yield* created
                // oxlint-disable-next-line effect-jobs/no-raw-sql -- Force PostgreSQL to terminate this idle transaction.
                yield* db.execute(sql`set local idle_in_transaction_session_timeout='200ms'`)
                yield* waitFor(next, false)

                return yield* Effect.fail("business error" as const)
              })
            )
          )

          assert(Exit.isFailure(lost), "Missing rollback failure")
          const failures = A.map(A.filter(lost.cause.reasons, Cause.isFailReason), (reason) => reason.error)

          expect(failures).toContain("business error")

          expect(failures).toContainEqual(
            expect.objectContaining({ _tag: "StorageError", outcome: "Unknown" })
          )

          expect(yield* jobs).toEqual([])
          expect(yield* business).toEqual([])
          yield* Jobs.transaction(created)
          expect(yield* jobs).toHaveLength(1)
          expect(yield* business).toHaveLength(1)
        }).pipe(Effect.provide(layer))
      }).pipe(Effect.provide(connection()))
    })
  )
)

const commitProxy = Effect.acquireRelease(
  Effect.suspend(() => CommitLoss.proxy(databaseUrl())),
  (resource) => Effect.sync(resource.close)
)

it.live("reconciles an operator retry after a lost COMMIT without creating a second successor", () =>
  Effect.gen(function* () {
    const proxy = yield* commitProxy

    yield* withDatabase(
      Effect.gen(function* () {
        const db = yield* Pg.makeWithDefaults()
        const namespace = "operator-loss"

        const layer = Layer.merge(Jobs.client(Send), Jobs.Admin.layer).pipe(
          Layer.provide(Postgres.layer(db, { namespace }))
        )

        const run = yield* Effect.provide(Jobs.transaction(Send.submit(1)), layer)
        const stopped = yield* Effect.provide(run.cancel, layer)

        const request = {
          key: "support:1",
          actor: "support",
          reason: "restored",
          revision: stopped.revision
        }

        const retry = Effect.flatMap(Jobs.Admin, (admin) => admin.retry(run.id, request))

        const lost = yield* Effect.flatMap(Pg.makeWithDefaults(), (remote) =>
          Effect.provide(
            Effect.flip(retry),
            Jobs.Admin.layer.pipe(Layer.provide(Postgres.layer(remote, { namespace })))
          )
        ).pipe(
          Effect.provide(Pg.DrizzlePostgresClient.layer({ url: proxy.url, ssl: false, maxConnections: 1 }))
        )

        expect(proxy.dropped()).toBe(true)
        expect(lost).toMatchObject({ _tag: "StorageError", outcome: "Unknown" })
        const admin = yield* Effect.provide(Jobs.Admin, layer)
        const receipt = yield* admin.receipt(request.key)
        expect(receipt?.result?.previousId).toBe(run.id)
        expect(yield* Effect.provide(retry, layer)).toEqual(receipt?.result)
        expect(yield* Stream.runCollect(admin.runs())).toHaveLength(2)

        // Corrupt evidence cannot authorize a second command or escape a validated read.
        yield* db.update(operations).set({ target: "unrelated" }).where(eq(operations.space, namespace))
        expect(yield* Effect.flip(admin.receipt(request.key))).toMatchObject({ operation: "decode" })
        expect(yield* Effect.flip(Effect.provide(retry, layer))).toMatchObject({ operation: "decode" })
        expect(yield* Stream.runCollect(admin.runs())).toHaveLength(2)
      })
    )
  })
)

it.live("recovers the body value once from a fresh run read after a lost COMMIT", () =>
  Effect.gen(function* () {
    const proxy = yield* commitProxy
    const writes = yield* Ref.make(0)
    const checks = yield* Ref.make(0)
    const hooks = yield* Ref.make(0)
    const namespace = "verify-commit"

    const result = yield* Effect.gen(function* () {
      const db = yield* Pg.makeWithDefaults()
      const layer = Jobs.client(Send).pipe(Layer.provide(Postgres.layer(db, { namespace })))

      return yield* Effect.gen(function* () {
        yield* Ref.update(writes, Num.increment)
        yield* db.insert(orders).values({ id: 31, note: "verified" })
        yield* db.$client.afterCommit(Ref.update(hooks, Num.increment))
        const run = yield* Send.submit(31, { key: "order:31" })

        return { run, order: 31 }
      }).pipe(
        Jobs.transaction({
          verify: ({ run }) =>
            Effect.andThen(
              Ref.update(checks, Num.increment),
              run.exists.pipe(
                Effect.retry({ times: 4, schedule: Schedule.spaced(100), while: Jobs.isTransientError })
              )
            )
        }),
        Effect.provide(layer)
      )
    }).pipe(
      Effect.provide(
        Pg.DrizzlePostgresClient.layer({
          url: proxy.url,
          ssl: false,
          connectTimeout: "1 second",
          acquireTimeout: "2 seconds",
          reconnect: { acquireTimeoutMs: 1200 },
          maxConnections: 1
        })
      )
    )

    expect(proxy.dropped()).toBe(true)
    expect([yield* Ref.get(writes), yield* Ref.get(checks), yield* Ref.get(hooks)]).toEqual([1, 1, 0])
    expect(result.run.submission).toBe("Inserted")

    yield* withDatabase(
      Effect.gen(function* () {
        const db = yield* Pg.makeWithDefaults()

        expect(yield* db.select({ id: runs.id }).from(runs).where(eq(runs.space, namespace))).toEqual([
          { id: result.run.id }
        ])

        expect(yield* db.select().from(orders).where(eq(orders.id, result.order))).toHaveLength(1)
      })
    )
  }).pipe(Effect.timeout("15 seconds"))
)

it.live(
  "returns Unknown on lost COMMIT, reconciles from a fresh session and never replays automatically",
  () =>
    Effect.gen(function* () {
      const proxy = yield* commitProxy

      yield* withDatabase(
        Effect.gen(function* () {
          const observer = yield* Pg.makeWithDefaults()
          const namespace = "commit"
          const jobs = observer.select().from(runs).where(eq(runs.space, namespace))

          yield* Effect.gen(function* () {
            const db = yield* Pg.makeWithDefaults()
            const layer = Jobs.client(Send).pipe(Layer.provide(Postgres.layer(db, { namespace })))
            const writes = yield* Ref.make(0)
            const hooks = yield* Ref.make(0)

            const create = Jobs.transaction(
              Effect.gen(function* () {
                yield* Ref.update(writes, Num.increment)
                yield* db.insert(orders).values({ id: 30, note: "unknown" })

                yield* db.$client.afterCommit(Ref.update(hooks, Num.increment))

                return yield* Send.submit(30, { key: "order:30" })
              })
            )

            const failure = yield* Effect.flip(Effect.provide(create, layer))
            expect(proxy.dropped()).toBe(true)
            expect(failure).toMatchObject({ _tag: "StorageError", outcome: "Unknown" })
            expect([yield* Ref.get(writes), yield* Ref.get(hooks)]).toEqual([1, 0])
            const visible = yield* jobs
            expect(visible).toHaveLength(1)
            expect(yield* observer.select().from(orders).where(eq(orders.id, 30))).toHaveLength(1)
            proxy.disable(true)
            const reconcile = Effect.provide(Jobs.transaction(Send.submit(30, { key: "order:30" })), layer)
            expect((yield* Effect.flip(reconcile))._tag).toBe("StorageError")
            proxy.disable(false)

            // The pool's next reconnect probe can be later than an individual
            // acquire timeout. Wait for a read on this pool before the one write.
            const ready = yield* db
              .select({ id: runs.id })
              .from(runs)
              .where(eq(runs.space, namespace))
              .pipe(Effect.retry({ times: 4, schedule: Schedule.spaced(100) }))

            assert.isDefined(visible[0])
            expect(ready).toEqual([{ id: visible[0].id }])
            expect((yield* reconcile).id).toBe(visible[0].id)
            expect(yield* jobs).toHaveLength(1)
            expect(yield* Ref.get(writes)).toBe(1)
          }).pipe(
            Effect.provide(
              Pg.DrizzlePostgresClient.layer({
                url: proxy.url,
                ssl: false,
                connectTimeout: "1 second",
                acquireTimeout: "2 seconds",
                reconnect: { acquireTimeoutMs: 1200 },
                maxConnections: 1
              })
            )
          )
        }).pipe(Effect.timeout("15 seconds"))
      )
    })
)
