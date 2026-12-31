import { createHash } from "node:crypto"
import { beforeAll, assert, expect, it } from "@effect/vitest"
import { eq, sql } from "drizzle-orm"
import { pgTable, text } from "drizzle-orm/pg-core"
import * as Pg from "drizzle-orm/postgres/effect"
import * as Array from "effect/Array"
import * as Boolean from "effect/Boolean"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as MutableRef from "effect/MutableRef"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import * as Str from "effect/String"
import * as Model from "../../src/core/Model.ts"
import { events, runs } from "../../src/drizzle/PostgresTables.ts"
import { Job, Jobs, Policy } from "../../src/index.ts"
import * as Postgres from "../../src/Postgres.ts"
import type * as Database from "../runtime/Database.ts"
import * as Fixture from "./Fixture.ts"

const Send = Job.make("Send", { input: Schema.Int, success: Schema.Int })
const worker = Jobs.worker(Send.handle(Effect.succeed))
const indexes = pgTable("pg_indexes", { schema: text("schemaname"), name: text("indexname") })
const database = MutableRef.make<ReturnType<typeof Database.postgres> | undefined>(undefined)

const current = () => {
  const instance = MutableRef.get(database)
  assert.isDefined(instance)

  return instance
}

it.live("classifies a serialization failure without exposing the driver error", () =>
  Effect.gen(function* () {
    const db = yield* Pg.makeWithDefaults()
    const namespace = "serialization"
    const layer = Jobs.client(Send).pipe(Layer.provide(Postgres.layer(db, { namespace })))

    // oxlint-disable-next-line effect-jobs/no-raw-sql -- Inject the PostgreSQL serialization SQLSTATE from inside a write.
    yield* db.execute(sql`create function reject_serialization() returns trigger language plpgsql as $$
      begin raise exception using errcode = '40001', message = 'PRIVATE_DETAIL'; end $$`)

    // oxlint-disable-next-line effect-jobs/no-raw-sql -- Run the serialization fault on actual submission writes.
    yield* db.execute(sql`create trigger reject_serialization before insert on ej_runs
      for each row when (new.space = 'serialization') execute function reject_serialization()`)

    const error = yield* Send.submit(1).pipe(Jobs.transaction, Effect.provide(layer), Effect.flip)

    expect(error).toMatchObject({ _tag: "StorageError", operation: "write", reason: "Serialization" })

    expect(Jobs.isTransientError(error)).toBe(true)
    expect(error).not.toHaveProperty("cause")
  }).pipe(Effect.provide(Fixture.connect(current())))
)

beforeAll(() =>
  Effect.gen(function* () {
    const instance = yield* Fixture.database
    MutableRef.set(database, instance)
    yield* Fixture.wait(instance)
    yield* Effect.provide(Fixture.migrate(), Fixture.connect(instance))
  })
)

it.live("preserves queued rows across the application migration and installs the expected indexes", () =>
  Effect.gen(function* () {
    const digest = Effect.fnUntraced(function* (length: number) {
      const bytes = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)))(
        Array.take(Postgres.migration, length)
      )

      return createHash("sha256").update(bytes).digest("hex")
    })

    expect(yield* digest(18)).toBe("a00ccfceeb1dfb284a2213db0d20ef907b8636a80f758cae5e2f9850e13fddda")
    expect(yield* digest(21)).toBe("fc811f8ecdd4694b3f69429d3eb67566b3f5c98673e47b40bd250cb58e3206ad")
    expect(yield* digest(22)).toBe("8381e4d9e361dba9d11130af0bf879714b06dc09fa0ee6c7c50da32e21fa4131")
    expect(yield* digest(23)).toBe("98069f9efbb7478e7ed5586c46719b2d19a2fec3e3311a7a4efa246c87442675")
    expect(yield* digest(26)).toBe("bcd5a57e52ea17e8a678fc20f8161ecb1a2ef750ef8763df2ea371bebc45a28e")

    // One connection with a private search path; the public installation cannot mask missing tables.
    const db = yield* Pg.makeWithDefaults()
    // oxlint-disable-next-line effect-jobs/no-raw-sql -- Isolate the old schema for the migration replay test.
    yield* db.execute(sql`create schema upgrade`)
    // oxlint-disable-next-line effect-jobs/no-raw-sql -- Resolve unqualified migration statements in the isolated upgrade schema.
    yield* db.execute(sql`set search_path to upgrade`)
    const store = Postgres.layer(db)
    const layer = Layer.merge(Jobs.client(Send), worker).pipe(Layer.provide(store))
    const submit = Jobs.transaction(Send.submit(1, { key: "upgrade" }))
    const readIndexes = db.select().from(indexes).where(eq(indexes.schema, "upgrade"))
    expect((yield* Effect.flip(Effect.provide(submit, layer)))._tag).toBe("StorageError")
    expect(yield* readIndexes).toEqual([])

    const initial = Array.take(Postgres.migration, 18)
    assert.isDefined(initial[0])
    yield* Effect.flip(Fixture.migrate([...initial, initial[0]]))
    expect(yield* readIndexes).toEqual([])
    yield* Fixture.migrate(initial)
    const first = yield* Effect.provide(submit, layer)
    const snapshot = db.select().from(runs)
    const before = yield* snapshot
    expect(before).toHaveLength(1)
    yield* Fixture.migrate(Array.drop(Postgres.migration, 18))
    expect(yield* snapshot).toEqual(before)
    const names = Array.map(yield* readIndexes, (index) => index.name)

    expect(names).toEqual(
      expect.arrayContaining([
        "ej_catalog",
        "ej_ready",
        "ej_lease",
        "ej_deadline",
        "ej_cleanup",
        "ej_fifo",
        "ej_occurrences",
        "ej_page",
        "ej_idle",
        "ej_trigger_due",
        "ej_operations_page",
        "ej_operations_target",
        "ej_observation",
        "ej_requirements_pkey",
        "ej_route_page",
        "ej_route_time",
        "ej_available"
      ])
    )

    const next = Job.make("Send", { version: 2, input: Schema.String, success: Schema.String })

    const updated = Layer.merge(Jobs.client(next), Jobs.worker(next.handle(Effect.succeed))).pipe(
      Layer.provide(store)
    )

    yield* Effect.gen(function* () {
      const second = yield* Jobs.transaction(next.submit("new", { key: "upgrade" }))
      expect(second.id).not.toBe(first.id)
      expect((yield* Jobs.drain()).started).toBe(1)
      expect(yield* second.await).toBe("new")
    }).pipe(Effect.provide(updated))

    yield* Effect.gen(function* () {
      expect((yield* first.status)._tag).toBe("Queued")
      expect((yield* submit).id).toBe(first.id)
      expect((yield* Jobs.drain()).started).toBe(1)
      expect(yield* first.await).toBe(1)
    }).pipe(Effect.provide(layer))
  }).pipe(Effect.provide(Pg.DrizzlePostgresClient.layer({ url: current().url, maxConnections: 1 })))
)

it.live("keeps polling predicates visible to generic plans and rechecks pauses after selection", () =>
  Effect.gen(function* () {
    // Assert query shape rather than machine-dependent execution times. An
    // inner null check still lets PostgreSQL materialize every predecessor.
    const reads = MutableRef.make<ReadonlyArray<string>>([])

    const logQuery: Pg.EffectLogger["Service"]["logQuery"] = (query) =>
      Effect.sync(() => MutableRef.update(reads, Array.append(query))).pipe(
        Effect.when(Effect.succeed(Str.startsWith(query, "select"))),
        Effect.asVoid
      )

    const db = yield* Pg.make().pipe(
      Effect.provideService(Pg.EffectLogger, {
        logQuery
      })
    )

    const store = yield* Postgres.make(db, { namespace: "non-fifo" })

    const layer = Layer.merge(Jobs.client(Send), Jobs.Admin.layer).pipe(
      Layer.provide(Layer.succeed(Jobs.Store, store))
    )

    yield* Effect.gen(function* () {
      const admin = yield* Jobs.Admin
      const run = yield* Jobs.transaction(Send.submit(1))

      yield* Jobs.transaction(
        Effect.gen(function* () {
          expect(yield* Effect.flip(store.pendingRoutes([Send], 1))).toMatchObject({ reason: "active" })
          expect(yield* Effect.flip(store.candidates([Send], 1))).toMatchObject({ reason: "active" })
          expect(yield* Effect.flip(store.recover([Send], 1))).toMatchObject({ reason: "active" })
        })
      )

      const [pending] = yield* store.pendingRoutes([Send], 1)
      assert.isDefined(pending)
      const page = Array.filter(MutableRef.get(reads), Str.includes("nulls first"))
      expect(page).toHaveLength(1)
      expect(page[0]).toMatch(/"routed" = false.*order by "ej_runs"\."sequence" asc nulls first/i)
      const policy = yield* Policy.resolve("Send@1", {})
      MutableRef.set(reads, [])
      yield* store.route(pending, yield* policy.forInput(1))
      const locks = Array.filter(MutableRef.get(reads), Str.includes('from "ej_runs"'))
      expect(locks).toHaveLength(1)
      expect(locks[0]).toContain("for update")
      MutableRef.set(reads, [])
      const [ticket] = yield* store.candidates([Send], 1)
      assert.isDefined(ticket)
      yield* store.nextWakeUp([Send])
      const routing = Array.filter(MutableRef.get(reads), Str.startsWith('select "created_at"'))
      expect(routing).toHaveLength(1)
      expect(routing[0]).toContain('"routed" = false')
      const scans = Array.filter(MutableRef.get(reads), Str.includes("cancelAfter"))
      expect(scans).toHaveLength(2)

      Array.forEach(scans, (query) => {
        expect(query).toMatch(/"ej_runs"\."fifo_key" is null\)* or \(*not exists/i)
        expect(query).toMatch(/"ej_runs"\."parent_id" is null\)* or \(*not exists/i)
        expect(query).toMatch(/"ej_runs"\."trigger_id" is null\)* or \(*not \(*exists/i)
        expect(query).toContain('"routed" = true')
        expect(query).toContain(`"state" in ('Queued', 'Scheduled', 'Retrying')`)
      })

      yield* admin.pause("default", { key: "pause", actor: "operator", reason: "maintenance" })
      MutableRef.set(reads, [])
      expect(yield* store.claim({ ticket, worker: "paused", lease: 1000 })).toBeUndefined()
      const claims = Array.filter(MutableRef.get(reads), Str.includes('from "ej_runs"'))
      expect(claims).toHaveLength(1)
      expect(claims[0]).toContain("for update skip locked")
      expect(Array.some(MutableRef.get(reads), Str.includes("cancelAfter"))).toBe(false)
      expect(yield* run.status).toMatchObject({ _tag: "Queued", attempt: 0 })
      yield* admin.resume("default", { key: "resume", actor: "operator", reason: "restored" })
      const owner = yield* store.claim({ ticket, worker: "active", lease: 1000 })
      assert.isDefined(owner)
      MutableRef.set(reads, [])
      yield* store.settle(owner, Model.Settlement.Success({ result: "1" }))
      const settlement = Array.filter(MutableRef.get(reads), Str.includes('from "ej_runs"'))
      expect(settlement).toHaveLength(1)
      expect(settlement[0]).toContain("for update")
    }).pipe(Effect.provide(layer))
  }).pipe(Effect.provide(Fixture.connect(current())))
)

it.live(
  "elects one payload under concurrent conflicting submissions and preserves the winning configuration",
  () =>
    Effect.gen(function* () {
      const db = yield* Pg.makeWithDefaults()
      const namespace = "race"

      const layer = Layer.merge(Jobs.client(Send), worker).pipe(
        Layer.provide(Postgres.layer(db, { namespace }))
      )

      yield* Effect.gen(function* () {
        const submit = (value: number, priority: number) =>
          Jobs.transaction(Send.submit(value, { key: "shared", priority }))

        const outcomes = yield* Effect.forEach(
          Array.range(0, 31),
          (i) =>
            submit(i % 2, i).pipe(
              Effect.match({ onFailure: (error) => error._tag, onSuccess: (run) => run.id })
            ),
          { concurrency: 16 }
        )

        const rows = yield* db.select().from(runs).where(eq(runs.space, namespace))
        expect(rows).toHaveLength(1)
        const [winner] = rows
        assert.isDefined(winner)
        const value = winner.priority % 2

        expect(outcomes).toEqual(
          Array.map(outcomes, (_, i) =>
            Boolean.match(i % 2 === value, { onTrue: () => winner.id, onFalse: () => "Conflict" })
          )
        )

        const run = yield* submit(value, 99)
        expect((yield* run.status).priority).toBe(winner.priority)
        expect((yield* Jobs.drain()).started).toBe(1)
        expect(yield* run.await).toBe(value)

        expect(Array.map(yield* Stream.runCollect(run.events), (event) => event.state)).toEqual([
          "Queued",
          "Running",
          "Succeeded"
        ])
      }).pipe(Effect.provide(layer))
    }).pipe(Effect.provide(Fixture.connect(current())))
)

it.live("rolls back the run when the event insert fails and rejects corrupt persisted evidence", () =>
  Effect.gen(function* () {
    const db = yield* Pg.makeWithDefaults()
    const namespace = "failure"

    const layer = Jobs.client(Send, { mode: "standalone" }).pipe(
      Layer.provide(Postgres.layer(db, { namespace }))
    )

    const submit = Effect.provide(Send.submit(1, { key: "one" }), layer)
    // oxlint-disable-next-line effect-jobs/no-raw-sql -- Reject event writes to verify rollback of the entire submission.
    yield* db.execute(sql`alter table ej_events add constraint reject_failure check (space <> 'failure')`)
    const failure = yield* Effect.flip(submit)
    expect(failure).toMatchObject({ _tag: "StorageError", operation: "write", reason: "Constraint" })
    expect(Jobs.isTransientError(failure)).toBe(false)
    expect(yield* db.select().from(runs).where(eq(runs.space, namespace))).toEqual([])
    expect(yield* db.select().from(events).where(eq(events.space, namespace))).toEqual([])
    // oxlint-disable-next-line effect-jobs/no-raw-sql -- Remove the injected constraint so the next submission can commit.
    yield* db.execute(sql`alter table ej_events drop constraint reject_failure`)
    const run = yield* submit
    yield* db.update(runs).set({ details: "{}" }).where(eq(runs.space, namespace))
    expect(yield* Effect.provide(run.exists, layer)).toBe(true)

    expect(yield* Effect.flip(Effect.provide(run.status, layer))).toMatchObject({
      _tag: "StorageError",
      operation: "decode",
      reason: "InvalidData"
    })
  }).pipe(Effect.provide(Fixture.connect(current())))
)
