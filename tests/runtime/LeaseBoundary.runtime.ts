import * as BunDb from "@effect/sql-sqlite-bun/SqliteClient"
import { sql } from "drizzle-orm"
import * as Db from "drizzle-orm/effect-sqlite-bun"
import { Effect, Layer } from "effect"
import { expect, it, vi } from "vitest"
import { Job, Jobs } from "../../src/index.js"
import * as Sqlite from "../../src/Sqlite.js"

it("skips a handler when SQLite wake delays claim commit beyond the lease and recovers once", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const db = yield* Db.makeWithDefaults()

      for (const statement of Sqlite.migration) {
        yield* db.run(sql.raw(statement))
      }

      const Work = Job.make("SlowWake")
      const invoke = vi.fn(() => Effect.void)
      let delay = false
      const store = Sqlite.layer(db, { wake: () => (delay ? Effect.sleep(200) : Effect.void) })
      const handler = Work.handle(invoke, { concurrency: 1 })

      yield* Effect.gen(function* () {
        const handle = yield* Jobs.transaction(Work.submit())
        delay = true

        const first = yield* Jobs.drain({ limit: 1 }).pipe(
          Effect.provide(Jobs.worker(handler, { lease: 100 }))
        )

        expect(first).toMatchObject({ started: 1, settled: 0 })
        expect(invoke).not.toHaveBeenCalled()
        expect(yield* handle.status).toMatchObject({ _tag: "Running", attempt: 1 })
        delay = false
        const second = yield* Jobs.drain({ limit: 1 }).pipe(Effect.provide(Jobs.worker(handler)))
        expect(second).toMatchObject({ recovered: 1, started: 1, settled: 1 })
        expect(invoke).toHaveBeenCalledTimes(1)
        expect(yield* handle.status).toMatchObject({ _tag: "Succeeded", attempt: 2 })
      }).pipe(Effect.provide(Jobs.client(Work).pipe(Layer.provideMerge(store))))
    }).pipe(Effect.provide(BunDb.layer({ filename: ":memory:" })))
  ))
