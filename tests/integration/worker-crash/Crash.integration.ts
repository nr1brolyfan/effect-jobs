import { fork } from "node:child_process"
import { once } from "node:events"
import { assert, expect, it } from "@effect/vitest"
import { sql } from "drizzle-orm"
import * as Array from "effect/Array"
import * as Boolean from "effect/Boolean"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Layer from "effect/Layer"
import * as Schedule from "effect/Schedule"
import * as Stream from "effect/Stream"
import * as Model from "../../../src/core/Model.ts"
import { runs } from "../../../src/drizzle/PostgresTables.ts"
import { Jobs } from "../../../src/index.ts"
import * as Postgres from "../../../src/Postgres.ts"
import * as Fixture from "../../postgresql/Fixture.ts"
import { Deliver, ledger, provider, requests } from "./Scenario.ts"

const launch = (url: string) => {
  const child = fork(new URL("./Worker.ts", import.meta.url), {
    execArgv: [],
    env: {},
    stdio: ["ignore", "ignore", "ignore", "ipc"]
  })

  const exited = once(child, "exit")
  child.send(url)

  const stop = Effect.promise(() => {
    Boolean.match(child.exitCode === null && child.signalCode === null, {
      onTrue: () => child.kill("SIGKILL"),
      onFalse: () => false
    })

    return exited
  })

  return {
    stop
  }
}

it.live("fences a killed worker after a committed delivery and redelivers with the same provider key", () =>
  Effect.gen(function* () {
    const instance = yield* Fixture.database
    yield* Fixture.wait(instance)

    yield* Effect.gen(function* () {
      const db = yield* Fixture.migrate()

      yield* db.execute(
        // oxlint-disable-next-line effect-jobs/no-raw-sql -- Install the requests table with application-owned DDL.
        sql`create table requests (key text not null, run text not null, attempt integer primary key)`
      )

      // oxlint-disable-next-line effect-jobs/no-raw-sql -- Install the ledger table with application-owned DDL.
      yield* db.execute(sql`create table ledger (key text primary key)`)
      const storage = yield* Postgres.make(db)
      const client = Jobs.client(Deliver).pipe(Layer.provide(Layer.succeed(Jobs.Store, storage)))
      const key = "invoice:42"

      yield* Effect.gen(function* () {
        const run = yield* Jobs.transaction(Deliver.submit(key, { key }))

        const child = yield* Effect.acquireRelease(
          Effect.sync(() => launch(instance.childUrl())),
          (worker) => worker.stop
        )

        const deliveries = db.select().from(requests).orderBy(requests.attempt)
        const first = { key, run: run.id, attempt: 1 }

        expect(
          yield* deliveries.pipe(
            Effect.repeat({ until: (rows) => rows.length > 0, schedule: Schedule.spaced(25) }),
            Effect.timeout(15000)
          )
        ).toEqual([first])

        expect(yield* db.select().from(ledger)).toEqual([{ key }])
        expect(yield* child.stop).toEqual([null, "SIGKILL"])

        const active = yield* storage.read(run.id)

        expect(active).toMatchObject({
          state: "Running",
          details: { worker: "original", attempt: 1, recoveries: 0 }
        })

        const [input] = yield* db.select({ json: runs.json, projection: runs.projection }).from(runs)

        assert.isDefined(input)
        assert.isNotNull(active.leaseUntil)
        assert.isNotNull(active.details.worker)
        assert.isNotNull(active.details.firstAttemptAt)
        assert.isNotNull(active.details.lastAttemptAt)
        assert.isNotNull(active.details.execution)

        const stale: Model.Claim = {
          id: run.id,
          parentId: active.parentId,
          name: active.name,
          version: active.version,
          worker: active.details.worker,
          generation: active.details.generation,
          attempt: active.details.attempt,
          retryAttempt: active.details.retries + 1,
          firstAttemptAt: active.details.firstAttemptAt,
          lastAttemptAt: active.details.lastAttemptAt,
          deadline: active.deadline,
          execution: active.details.execution,
          metadata: active.details.metadata,
          input
        }

        const recover = storage.recover([Deliver], 1)
        expect(yield* storage.check(stale)).toBe("Running")
        expect(yield* recover).toBe(0)
        expect(yield* storage.candidates([Deliver], 1)).toEqual([])
        expect(yield* storage.read(run.id)).toEqual(active)

        expect(
          yield* recover.pipe(
            Effect.repeat({ until: (count) => count > 0, schedule: Schedule.spaced(50) }),
            Effect.timeout(8000)
          )
        ).toBe(1)

        const recovered = yield* storage.read(run.id)
        expect(recovered.updatedAt).toBeGreaterThanOrEqual(active.leaseUntil)

        expect(recovered).toMatchObject({
          state: "Queued",
          leaseUntil: null,
          details: { worker: null, recoveries: 1, retries: 0 }
        })

        const delivered = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const deliver = yield* Effect.provide(provider, yield* Layer.build(Fixture.connect(instance)))

        const handler = deliver(
          Deferred.succeed(delivered, undefined).pipe(Effect.andThen(Deferred.await(release)))
        )

        const replacement = Jobs.worker(handler, { id: "replacement" }).pipe(
          Layer.provide(Postgres.layer(db))
        )

        const drain = yield* Effect.forkChild(Effect.provide(Jobs.drain({ limit: 1 }), replacement))
        yield* Deferred.await(delivered).pipe(Effect.timeout(5000))
        const current = yield* storage.read(run.id)
        expect(current.details.generation).toBeGreaterThan(stale.generation)
        expect(current.details.worker).toBe("replacement")
        expect((yield* Effect.flip(storage.renew(stale, 60000)))._tag).toBe("LeaseLost")

        expect(
          (yield* Effect.flip(storage.settle(stale, Model.Settlement.Success({ result: '"stale"' }))))._tag
        ).toBe("LeaseLost")

        expect(yield* storage.read(run.id)).toEqual(current)
        yield* Deferred.succeed(release, undefined)
        expect(yield* Fiber.join(drain)).toMatchObject({ started: 1, settled: 1 })
        expect(yield* run.await).toBe(key)

        expect(yield* run.status).toMatchObject({
          _tag: "Succeeded",
          attempt: 2,
          recoveries: 1,
          retries: 0
        })

        expect(Array.map(yield* Stream.runCollect(run.events), (event) => event.action)).toEqual([
          "Submitted",
          "Claimed",
          "Recovered",
          "Claimed",
          "Settled"
        ])

        expect(yield* deliveries).toEqual([first, { ...first, attempt: 2 }])
        expect(yield* db.select().from(ledger)).toEqual([{ key }])

        expect(yield* db.select({ json: runs.json, projection: runs.projection }).from(runs)).toEqual([input])
      }).pipe(Effect.provide(client))
    }).pipe(Effect.provide(Fixture.connect(instance)), Effect.timeout(35000))
  }).pipe(Effect.scoped)
)
