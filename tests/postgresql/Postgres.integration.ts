import { createHash } from "node:crypto"
import { eq, sql } from "drizzle-orm"
import { pgTable, text } from "drizzle-orm/pg-core"
import * as Pg from "drizzle-orm/postgres/effect"
import { Effect, Layer, Schema, Stream } from "effect"
import { beforeAll, expect, it } from "vitest"
import { events, runs } from "../../src/drizzle/PostgresTables.js"
import { Job, Jobs } from "../../src/index.js"
import * as Postgres from "../../src/Postgres.js"
import * as Database from "../runtime/Database.js"
import * as Fixture from "./Fixture.js"

const Send = Job.make("Send", { input: Schema.Int, success: Schema.Int })
const worker = Jobs.worker(Send.handle(Effect.succeed))
const indexes = pgTable("pg_indexes", { schema: text("schemaname"), name: text("indexname") })
let instance: ReturnType<typeof Database.postgres>

beforeAll(() => {
  instance = Database.postgres()

  return () => instance.close()
})

beforeAll(async () => {
  await Effect.runPromise(Fixture.wait(instance))
  await Effect.runPromise(Effect.provide(Fixture.migrate(), Fixture.connect(instance)))
})

it("preserves queued rows across the application migration and installs the expected indexes", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const digest = (length: number) =>
        createHash("sha256")
          .update(JSON.stringify(Postgres.migration.slice(0, length)))
          .digest("hex")

      expect(digest(18)).toBe("a00ccfceeb1dfb284a2213db0d20ef907b8636a80f758cae5e2f9850e13fddda")
      expect(digest(21)).toBe("fc811f8ecdd4694b3f69429d3eb67566b3f5c98673e47b40bd250cb58e3206ad")
      expect(digest(22)).toBe("8381e4d9e361dba9d11130af0bf879714b06dc09fa0ee6c7c50da32e21fa4131")
      expect(digest(23)).toBe("98069f9efbb7478e7ed5586c46719b2d19a2fec3e3311a7a4efa246c87442675")

      // One connection with a private search path; the public installation cannot mask missing tables.
      const db = yield* Pg.makeWithDefaults()
      yield* db.execute(sql`create schema upgrade`)
      yield* db.execute(sql`set search_path to upgrade`)
      const store = Postgres.layer(db)
      const layer = Layer.merge(Jobs.client(Send), worker).pipe(Layer.provide(store))
      const submit = Jobs.transaction(Send.submit(1, { key: "upgrade" }))
      const readIndexes = db.select().from(indexes).where(eq(indexes.schema, "upgrade"))
      expect((yield* Effect.flip(Effect.provide(submit, layer)))._tag).toBe("StorageError")
      expect(yield* readIndexes).toEqual([])

      const initial = Postgres.migration.slice(0, 18)
      yield* Effect.flip(Fixture.migrate([...initial, initial[0]!]))
      expect(yield* readIndexes).toEqual([])
      yield* Fixture.migrate(initial)
      const first = yield* Effect.provide(submit, layer)
      const snapshot = db.select().from(runs)
      const before = yield* snapshot
      expect(before).toHaveLength(1)
      yield* Fixture.migrate(Postgres.migration.slice(18))
      expect(yield* snapshot).toEqual(before)
      const names = (yield* readIndexes).map((index) => index.name)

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
          "ej_requirements_pkey"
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
    }).pipe(Effect.provide(Pg.DrizzlePostgresClient.layer({ url: instance.url, maxConnections: 1 })))
  ))

it("elects one payload under concurrent conflicting submissions and preserves the winning configuration", () =>
  Effect.runPromise(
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
          Array.from({ length: 32 }, (_, i) => i),
          (i) =>
            submit(i % 2, i).pipe(
              Effect.match({ onFailure: (error) => error._tag, onSuccess: (run) => run.id })
            ),
          { concurrency: 16 }
        )

        const rows = yield* db.select().from(runs).where(eq(runs.space, namespace))
        expect(rows).toHaveLength(1)
        const winner = rows[0]!
        const value = winner.priority % 2
        expect(outcomes).toEqual(outcomes.map((_, i) => (i % 2 === value ? winner.id : "Conflict")))
        const run = yield* submit(value, 99)
        expect((yield* run.status).priority).toBe(winner.priority)
        expect((yield* Jobs.drain()).started).toBe(1)
        expect(yield* run.await).toBe(value)

        expect((yield* Stream.runCollect(run.events)).map((event) => event.state)).toEqual([
          "Queued",
          "Running",
          "Succeeded"
        ])
      }).pipe(Effect.provide(layer))
    }).pipe(Effect.provide(Fixture.connect(instance)))
  ))

it("rolls back the run when the event insert fails and rejects corrupt persisted evidence", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const db = yield* Pg.makeWithDefaults()
      const namespace = "failure"

      const layer = Jobs.client(Send, { mode: "standalone" }).pipe(
        Layer.provide(Postgres.layer(db, { namespace }))
      )

      const submit = Effect.provide(Send.submit(1, { key: "one" }), layer)
      yield* db.execute(sql`alter table ej_events add constraint reject_failure check (space <> 'failure')`)
      expect((yield* Effect.flip(submit))._tag).toBe("StorageError")
      expect(yield* db.select().from(runs).where(eq(runs.space, namespace))).toEqual([])
      expect(yield* db.select().from(events).where(eq(events.space, namespace))).toEqual([])
      yield* db.execute(sql`alter table ej_events drop constraint reject_failure`)
      const run = yield* submit
      yield* db.update(runs).set({ details: "{}" }).where(eq(runs.space, namespace))

      expect(yield* Effect.flip(Effect.provide(run.status, layer))).toMatchObject({
        _tag: "StorageError",
        operation: "decode"
      })
    }).pipe(Effect.provide(Fixture.connect(instance)))
  ))
