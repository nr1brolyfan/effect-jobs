import * as BunDb from "@effect/sql-sqlite-bun/SqliteClient"
import { expect, it, vi } from "@effect/vitest"
import { sql } from "drizzle-orm"
import * as Db from "drizzle-orm/effect-sqlite-bun"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Ref from "effect/Ref"
import * as TestClock from "effect/testing/TestClock"
import { Job, Jobs } from "../../src/index.ts"
import * as Sqlite from "../../src/Sqlite.ts"

it.live("skips a handler when SQLite wake delays claim commit beyond the lease and recovers once", () =>
  Effect.gen(function* () {
    const db = yield* Db.makeWithDefaults()

    // oxlint-disable-next-line effect-jobs/no-raw-sql -- Apply the registered migration statements byte for byte.
    yield* Effect.forEach(Sqlite.migration, (statement) => db.run(sql.raw(statement)), { discard: true })

    const Work = Job.make("SlowWake")
    const invoke = vi.fn(() => Effect.void)
    const delay = yield* Ref.make(false)

    const store = Sqlite.layer(db, {
      wake: () => TestClock.adjust(100).pipe(Effect.when(Ref.get(delay)), Effect.asVoid)
    })

    const handler = Work.handle(invoke, { concurrency: 1 })

    yield* Effect.gen(function* () {
      const handle = yield* Jobs.transaction(Work.submit())
      yield* Ref.set(delay, true)

      const first = yield* Jobs.drain({ limit: 1 }).pipe(Effect.provide(Jobs.worker(handler, { lease: 100 })))

      expect(first).toMatchObject({ started: 1, settled: 0 })
      expect(invoke).not.toHaveBeenCalled()
      expect(yield* handle.status).toMatchObject({ _tag: "Running", attempt: 1 })
      yield* Ref.set(delay, false)
      const second = yield* Jobs.drain({ limit: 1 }).pipe(Effect.provide(Jobs.worker(handler)))
      expect(second).toMatchObject({ recovered: 1, started: 1, settled: 1 })
      expect(invoke).toHaveBeenCalledTimes(1)
      expect(yield* handle.status).toMatchObject({ _tag: "Succeeded", attempt: 2 })
    }).pipe(Effect.provide(Layer.merge(Jobs.client(Work).pipe(Layer.provideMerge(store)), TestClock.layer())))
  }).pipe(Effect.provide(BunDb.layer({ filename: ":memory:" })))
)
