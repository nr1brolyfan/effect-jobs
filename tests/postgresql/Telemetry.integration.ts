import { expect, it } from "@effect/vitest"
import { sql } from "drizzle-orm"
import * as Pg from "drizzle-orm/postgres/effect"
import * as Array from "effect/Array"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import * as Server from "../benchmarks/postgresql/Server.ts"
import * as Database from "../runtime/Database.ts"
import * as Fixture from "./Fixture.ts"

it.live("observes a blocked PostgreSQL session independently and omits the private statement", () =>
  Effect.gen(function* () {
    const instance = yield* Effect.acquireRelease(Effect.sync(Database.profiled), (db) =>
      Effect.sync(db.close)
    )

    yield* Fixture.wait(instance)

    const exercise = Effect.gen(function* () {
      const db = yield* Fixture.migrate()
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      // oxlint-disable-next-line effect-jobs/no-raw-sql -- Hold a transaction advisory lock to test redaction of blocked statements.
      const lock = sql`select pg_advisory_xact_lock(123), 'private-test-statement'`

      const holder = yield* db
        .transaction((tx) =>
          Effect.gen(function* () {
            yield* tx.execute(lock)
            yield* Deferred.succeed(entered, undefined)
            yield* Deferred.await(release)
          })
        )
        .pipe(Effect.forkChild)

      yield* Deferred.await(entered)
      const waiter = yield* db.execute(lock).pipe(Effect.forkChild)

      const observe = Effect.gen(function* () {
        const observer = yield* Server.connect

        const sessions = yield* observer.sessions.pipe(
          Effect.filterOrFail(
            (rows) => Array.some(rows, (row) => row.wait === "Lock" && row.slow === "other"),
            () => "expected a slow lock wait"
          ),
          Effect.retry({ times: 40, schedule: Schedule.spaced(25) })
        )

        yield* Deferred.succeed(release, undefined)
        yield* Fiber.join(holder)
        yield* Fiber.join(waiter)
        const report = yield* observer.report
        expect(Array.some(report.queries, (q) => q.label === "other" && q.execMs >= 25)).toBe(true)

        const encoded = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))({
          sessions,
          report
        })

        expect(encoded).not.toContain("private-test-statement")
        expect(encoded).not.toContain("pg_advisory")
      })

      yield* observe.pipe(
        Effect.provide(Pg.DrizzlePostgresClient.layer({ url: instance.url, maxConnections: 1 })),
        Effect.ensuring(Deferred.succeed(release, undefined))
      )
    })

    yield* exercise.pipe(
      Effect.provide(Pg.DrizzlePostgresClient.layer({ url: instance.url, maxConnections: 2 }))
    )
  }).pipe(Effect.scoped)
)
