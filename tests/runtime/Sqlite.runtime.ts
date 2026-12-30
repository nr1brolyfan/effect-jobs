import { createHash } from "node:crypto"
import * as BunDb from "@effect/sql-sqlite-bun/SqliteClient"
import { expect, it } from "@effect/vitest"
import { sql } from "drizzle-orm"
import * as Db from "drizzle-orm/effect-sqlite-bun"
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core"
import * as Array from "effect/Array"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Layer from "effect/Layer"
import * as Logger from "effect/Logger"
import * as MutableRef from "effect/MutableRef"
import * as Option from "effect/Option"
import * as Ref from "effect/Ref"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import * as Tracer from "effect/Tracer"
import { vi } from "vitest"
import { Job, Jobs } from "../../src/index.ts"
import * as Sqlite from "../../src/Sqlite.ts"
import * as RequiredWrites from "./RequiredWrites.ts"
import * as Storage from "./Storage.ts"
import * as Transactions from "./Transactions.ts"

const orders = sqliteTable("orders", { id: integer("id").primaryKey(), note: text("note").notNull() })
const Send = Job.make("Send", { input: Schema.Int, success: Schema.String })

const database = Effect.gen(function* () {
  const db = yield* Db.makeWithDefaults()

  yield* db.transaction((tx) =>
    Effect.gen(function* () {
      // oxlint-disable-next-line effect-jobs/no-raw-sql -- Apply the registered migration statements byte for byte.
      yield* Effect.forEach(Sqlite.migration, (statement) => tx.run(sql.raw(statement)), { discard: true })

      // oxlint-disable-next-line effect-jobs/no-raw-sql -- Install the orders table with application-owned DDL.
      yield* tx.run(sql`create table orders (id integer primary key, note text not null)`)
    })
  )

  return db
})

const memory = (foreignKeys: boolean) => BunDb.layer({ filename: ":memory:", foreignKeys })

RequiredWrites.suite(
  ({ table, action, when }, test) =>
    Effect.gen(function* () {
      const db = yield* database

      // oxlint-disable-next-line effect-jobs/no-raw-sql -- Trigger events require a keyword from the fixed fault matrix.
      const event = sql.raw(action)
      // oxlint-disable-next-line effect-jobs/no-raw-sql -- The trigger predicate is fixed by the test and cannot use bind parameters.
      const predicate = sql.raw(when ?? "true")

      // oxlint-disable-next-line effect-jobs/no-raw-sql -- Simulate a skipped write with a database trigger.
      yield* db.run(sql`create trigger omit before ${event} on ${sql.identifier(table)}
        when (${predicate}) begin select raise(ignore); end`)

      yield* Effect.provide(test, RequiredWrites.provide(Sqlite.layer(db)))
    }).pipe(Effect.provide(memory(true))),
  "insert"
)

it.live("classifies a SQLite constraint without exposing the SQL or input", () =>
  Effect.gen(function* () {
    const db = yield* database

    // oxlint-disable-next-line effect-jobs/no-raw-sql -- Force SQLite to abort an event write inside the transaction.
    yield* db.run(sql`create trigger reject before insert on ej_events begin
      select raise(abort, 'PRIVATE_TRIGGER'); end`)

    const layer = Jobs.client(Send).pipe(Layer.provide(Sqlite.layer(db)))
    const checked = Send.submit(2).pipe(Jobs.transaction({ verify: (run) => run.exists }))

    expect(yield* db.transaction(() => Effect.flip(Effect.provide(checked, layer)))).toMatchObject({
      _tag: "TransactionRequired",
      reason: "outermost"
    })

    const failure = yield* Send.submit(1).pipe(Jobs.transaction, Effect.provide(layer), Effect.flip)
    expect(failure).toMatchObject({ _tag: "StorageError", operation: "write", reason: "Constraint" })
    expect(Jobs.isTransientError(failure)).toBe(false)
    expect(failure).not.toHaveProperty("cause")
  }).pipe(Effect.provide(memory(true)))
)

it.live("keeps the original uncertainty when a deferred constraint leaves no run after COMMIT", () =>
  Effect.gen(function* () {
    const db = yield* database
    const layer = Jobs.client(Send).pipe(Layer.provide(Sqlite.layer(db)))
    const evidence = yield* Ref.make<ReadonlyArray<boolean>>([])

    // oxlint-disable-next-line effect-jobs/no-raw-sql -- Defer the foreign key check until COMMIT to test its failure path.
    yield* db.run(sql`create table deferred_orders (
      id integer references orders(id) deferrable initially deferred
    )`)

    const deferredOrders = sqliteTable("deferred_orders", { id: integer("id") })

    const failed = yield* Effect.gen(function* () {
      yield* db.insert(deferredOrders).values({ id: 1 })

      return yield* Send.submit(1)
    }).pipe(
      Jobs.transaction({
        verify: (run) => run.exists.pipe(Effect.tap((found) => Ref.update(evidence, Array.append(found))))
      }),
      Effect.provide(layer),
      Effect.flip
    )

    expect(yield* Ref.get(evidence)).toEqual([false])

    expect(failed).toMatchObject({
      _tag: "StorageError",
      operation: "transaction",
      outcome: "Unknown",
      reason: "Constraint"
    })
  }).pipe(Effect.provide(memory(true)))
)

it.live("does not recover a SQL finalizer defect after a successful commit", () =>
  Effect.gen(function* () {
    const db = yield* database
    const layer = Jobs.client(Send).pipe(Layer.provide(Sqlite.layer(db)))
    // oxlint-disable-next-line effect-jobs/no-raw-sql -- Exercise the native driver error with a recognizable private table name.
    const defect = yield* Effect.flip(db.$client`select * from PRIVATE_MISSING_TABLE`)
    const transaction = db.$client.withTransaction
    const called = yield* Ref.make(false)

    using spy = vi.spyOn(db.$client, "withTransaction")

    spy.mockImplementationOnce(<A, E, R>(body: Effect.Effect<A, E, R>) =>
      Effect.andThen(transaction(body), Effect.die(defect))
    )

    const result = yield* Send.submit(1).pipe(
      Jobs.transaction({ verify: () => Effect.as(Ref.set(called, true), true) }),
      Effect.provide(layer),
      Effect.exit
    )

    expect(Exit.hasDies(result)).toBe(true)
    expect(yield* Ref.get(called)).toBe(false)
  }).pipe(Effect.provide(memory(true)))
)

it.live("keeps application wake and cleanup callbacks off library spans", () =>
  Effect.gen(function* () {
    const db = yield* database
    const recorded = MutableRef.make<ReadonlyArray<Tracer.NativeSpan>>([])
    const called = yield* Ref.make<ReadonlyArray<string>>([])

    const span: Tracer.Tracer["span"] = (options) => {
      const created = new Tracer.NativeSpan(options)
      MutableRef.update(recorded, Array.append(created))

      return created
    }

    const tracer = Tracer.make({
      span
    })

    const callback = Effect.fnUntraced(function* (name: string) {
      yield* Ref.update(called, Array.append(name))
      yield* Effect.annotateCurrentSpan("callback", name)
      yield* Effect.logInfo("callback")
    })

    const layer = Layer.mergeAll(
      Jobs.client(Send),
      Jobs.worker(Send.handle(() => Effect.succeed("done"), { retention: { success: 0 } })),
      Jobs.Admin.layer
    ).pipe(
      Layer.provide(
        Sqlite.layer(db, {
          wake: () => callback("wake"),
          cleanup: () => Effect.as(callback("cleanup"), "release" as const)
        })
      ),
      Layer.merge(Logger.layer([Logger.tracerLogger]))
    )

    yield* Effect.gen(function* () {
      yield* Jobs.transaction(Send.submit(1))
      yield* Jobs.drain()
      yield* (yield* Jobs.Admin).cleanup({ limit: 1 })
    }).pipe(Effect.provide(layer), Effect.withTracer(tracer))

    const spans = MutableRef.get(recorded)
    expect(yield* Ref.get(called)).toEqual(expect.arrayContaining(["wake", "cleanup"]))
    expect(spans.length).toBeGreaterThan(0)

    Array.forEach(spans, (span) => {
      expect(span.attributes.has("callback")).toBe(false)
      expect(Array.map(span.events, ([name]) => name)).not.toContain("callback")
    })
  }).pipe(Effect.provide(memory(true)))
)

it.live("keeps SQLite domain writes and jobs atomic across overlapping savepoints", () =>
  Effect.gen(function* () {
    const db = yield* database
    const submit = Send.submit(1)
    const layer = Layer.merge(Jobs.client(Send), Jobs.Admin.layer).pipe(Layer.provide(Sqlite.layer(db)))

    yield* Transactions.verify(
      db.insert(orders).values({ id: 1, note: "overlap" }),
      submit,
      db.transaction(() => Effect.ignore(submit))
    ).pipe(Effect.provide(layer))

    expect(yield* db.select().from(orders)).toEqual([])
  }).pipe(Effect.provide(memory(true)))
)

it.live("retains interrupted SQLite rollback uncertainty without exposing driver defects", () =>
  Effect.gen(function* () {
    const db = yield* database
    const layer = Jobs.client(Send).pipe(Layer.provide(Sqlite.layer(db)))

    // oxlint-disable-next-line effect-jobs/no-raw-sql -- Invalidate the driver savepoint to exercise rollback failure handling.
    yield* Transactions.interruptedRollback(db.run(sql`release savepoint effect_sql_1`)).pipe(
      Effect.provide(layer)
    )
  }).pipe(Effect.provide(memory(true)))
)

it.effect("preserves registered SQLite statements when appending concurrency requirements", () =>
  Effect.gen(function* () {
    const encode = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)))

    const digest = (length: number) =>
      encode(Array.take(Sqlite.migration, length)).pipe(
        Effect.map((bytes) => createHash("sha256").update(bytes).digest("hex"))
      )

    expect(yield* digest(22)).toBe("97ce24168a19be6d0b6df8684329da9e2d7647a10e732ff9dab0a714ca1d2f5f")
    expect(yield* digest(23)).toBe("a58efb8859a1265d2ea76b363b6d661c4851ba0674db70f695a0e64368a40d3f")
  })
)

Storage.suite((namespace, test, cleanup) =>
  Effect.flatMap(database, (db) =>
    Effect.provide(
      test,
      Storage.provide(
        Sqlite.layer(db, {
          namespace,
          ...Option.match(Option.fromNullishOr(cleanup), {
            onNone: () => ({}),
            onSome: (cleanup) => ({ cleanup })
          })
        })
      )
    )
  ).pipe(Effect.provide(memory(false)))
)

it.live("wakes a FIFO successor when a paused head is cancelled outside the worker", () =>
  Effect.gen(function* () {
    const db = yield* database
    const wakes = yield* Ref.make<ReadonlyArray<number>>([])

    const storage = Sqlite.layer(db, {
      wake: (at) => Ref.update(wakes, Array.append(at))
    })

    const handler = Send.handle((id) => Effect.succeed(String(id)), { ordering: "fifo" })
    const layer = Layer.merge(Jobs.client(Send), Jobs.worker(handler)).pipe(Layer.provide(storage))

    yield* Effect.gen(function* () {
      const head = yield* Jobs.transaction(Send.submit(1))
      yield* head.pause
      const next = yield* Jobs.transaction(Send.submit(2))
      expect(yield* Jobs.drain()).toMatchObject({ started: 0, nextWakeUp: null })
      yield* Ref.set(wakes, [])
      const cancelled = yield* head.cancel
      expect(yield* Ref.get(wakes)).toEqual([cancelled.updatedAt])
      expect((yield* Jobs.drain()).settled).toBe(1)
      expect(yield* next.await).toBe("2")
    }).pipe(Effect.provide(layer))
  }).pipe(Effect.provide(memory(true)))
)

it.live("atomically commits both tables, rolls back a failed savepoint and closes a caught conflict", () =>
  Effect.gen(function* () {
    const db = yield* database
    const handler = Send.handle((id) => Effect.succeed(`sent:${id}`))

    const layer = Layer.mergeAll(Jobs.client(Send), Jobs.worker(handler), Jobs.Admin.layer).pipe(
      Layer.provide(Sqlite.layer(db))
    )

    const create = (id: number, key: string) =>
      Effect.gen(function* () {
        yield* db.insert(orders).values({ id, note: "created" })

        return yield* Send.submit(id, { key })
      })

    yield* Effect.gen(function* () {
      expect((yield* Effect.flip(Send.submit(1)))._tag).toBe("TransactionRequired")

      const handle = yield* Jobs.transaction(
        Effect.gen(function* () {
          const handle = yield* create(1, "order")

          yield* Effect.ignore(Jobs.transaction(Effect.andThen(create(2, "inner"), Effect.fail("rollback"))))

          return handle
        })
      )

      const failure = yield* Effect.flip(Jobs.transaction(Effect.ignore(create(3, "order"))))
      expect(failure).toMatchObject({ _tag: "TransactionRequired", reason: "rollback-only" })
      expect(yield* db.select().from(orders)).toEqual([{ id: 1, note: "created" }])
      expect((yield* Jobs.drain()).started).toBe(1)
      expect(yield* handle.await).toBe("sent:1")

      expect(Array.map(yield* Stream.runCollect(handle.events), (event) => event.state)).toEqual([
        "Queued",
        "Running",
        "Succeeded"
      ])

      const admin = yield* Jobs.Admin
      expect(yield* Stream.runCollect(admin.runs())).toHaveLength(1)
    }).pipe(Effect.provide(layer))
  }).pipe(Effect.provide(memory(true)))
)
