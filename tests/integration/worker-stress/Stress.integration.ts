import { fork } from "node:child_process"
import { assert, expect, it } from "@effect/vitest"
import { and, eq, inArray, sql } from "drizzle-orm"
import { boolean, integer, pgTable, text } from "drizzle-orm/pg-core"
import * as Array from "effect/Array"
import * as Boolean from "effect/Boolean"
import * as Config from "effect/Config"
import * as Console from "effect/Console"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Random from "effect/Random"
import { runs } from "../../../src/drizzle/PostgresTables.ts"
import { Jobs } from "../../../src/index.ts"
import * as Postgres from "../../../src/Postgres.ts"
import * as Fixture from "../../postgresql/Fixture.ts"
import {
  cancellations,
  Deliver,
  gates,
  install,
  keys,
  ledger,
  probes,
  requests,
  slots,
  StressFailure,
  submissions,
  waitFor
} from "./Scenario.ts"
import { verify } from "./Verify.ts"

const locks = pgTable("pg_locks", {
  pid: integer("pid"),
  relation: integer("relation"),
  mode: text("mode"),
  granted: boolean("granted")
})

const launch = Effect.fnUntraced(function* (slot: string, url: string, restart: boolean) {
  const worker = Boolean.match(restart, { onTrue: () => `${slot}-restart`, onFalse: () => slot })
  const exit = yield* Deferred.make<{ code: number | null; signal: NodeJS.Signals | null }>()
  const exited = Deferred.await(exit)

  const child = yield* Effect.acquireRelease(
    Effect.sync(() => {
      const handle = fork(new URL("./Worker.ts", import.meta.url), {
        execArgv: [],
        env: {},
        stdio: ["ignore", "ignore", "inherit", "ipc"]
      })

      handle.once("close", (code, signal) => Deferred.doneUnsafe(exit, Effect.succeed({ code, signal })))

      return handle
    }),
    (child) =>
      Effect.gen(function* () {
        yield* Effect.sync(() => child.kill("SIGKILL")).pipe(
          Effect.when(Effect.succeed(child.exitCode === null && child.signalCode === null))
        )

        yield* exited.pipe(Effect.timeout(3000), Effect.orDie)
      })
  )

  yield* Effect.callback<void, StressFailure>((resume) => {
    const failed = () => resume(Effect.fail(new StressFailure({ message: `Unable to start ${worker}` })))
    child.once("error", failed)

    child.send({ url, worker, restart }, (error) =>
      Boolean.match(error === null, {
        onTrue: () => resume(Effect.void),
        onFalse: failed
      })
    )
  })

  const kill = Effect.sync(() => child.kill("SIGKILL")).pipe(Effect.andThen(exited), Effect.timeout(3000))

  return {
    worker,
    exited,
    kill
  }
})

it.live("recovers committed deliveries across seeded process kills under identical-key contention", () =>
  Effect.gen(function* () {
    const seed = yield* Config.Int("EJ_STRESS_SEED").pipe(Config.withDefault(20))
    const victims = Array.take(yield* Random.shuffle(slots).pipe(Random.withSeed(seed)), 3)
    yield* Console.log("PostgreSQL process stress", { seed, victims })
    const instance = yield* Fixture.database
    yield* Fixture.wait(instance).pipe(Effect.timeout("30 seconds"))

    yield* Effect.gen(function* () {
      const db = yield* Fixture.migrate()
      yield* install(db)
      const url = instance.childUrl()

      // Hold the first INSERT in every process until all eight sessions are competing.
      const original = yield* db.transaction((tx) =>
        Effect.gen(function* () {
          // oxlint-disable-next-line effect-jobs/no-raw-sql -- Hold a table lock until every competing worker attempts its first insert.
          yield* tx.execute(sql`lock table ej_runs in share mode`)
          const children = yield* Effect.forEach(slots, (slot) => launch(slot, url, false))

          const blocked = tx
            .select({ pid: locks.pid })
            .from(locks)
            .where(
              and(
                // oxlint-disable-next-line effect-jobs/no-raw-sql -- Resolve the run table OID in the current PostgreSQL search path.
                eq(locks.relation, sql`'ej_runs'::regclass`),
                eq(locks.mode, "RowExclusiveLock"),
                eq(locks.granted, false)
              )
            )

          const waiting = yield* waitFor("concurrent inserts", blocked, slots.length)
          expect(new Set(Array.map(waiting, (row) => row.pid)).size).toBe(slots.length)

          return children
        })
      )

      const first = yield* waitFor("committed deliveries", db.select().from(requests), probes.length)
      expect(first).toHaveLength(slots.length)
      expect(Array.map(first, (row) => row.worker)).toEqual(expect.arrayContaining(slots))
      expect(yield* db.select().from(ledger)).toHaveLength(probes.length)

      const killed = Array.filter(original, ({ worker }) => victims.includes(worker))
      const survivors = Array.filter(original, ({ worker }) => !victims.includes(worker))

      yield* Effect.forEach(
        killed,
        ({ kill }) => Effect.map(kill, (exit) => expect(exit).toEqual({ code: null, signal: "SIGKILL" })),
        { concurrency: "unbounded" }
      )

      const lost = Array.filter(first, (row) => victims.includes(row.worker))
      const active = yield* db.select().from(runs).where(inArray(runs.owner, victims))
      expect(active).toHaveLength(victims.length)

      Array.forEach(active, (run) => {
        assert.isNotNull(run.leaseUntil)
        expect(run.state).toBe("Running")
        expect(lost).toContainEqual(expect.objectContaining({ worker: run.owner, attempt: 1, run: run.id }))
      })

      const replacements = yield* Effect.forEach(victims, (slot) => launch(slot, url, true))

      const repeated = yield* waitFor(
        "replacement deliveries",
        db.select().from(requests).where(eq(requests.attempt, 2)),
        victims.length
      )

      expect(repeated).toHaveLength(victims.length)

      expect(Array.map(repeated, (row) => row.worker)).toEqual(
        expect.arrayContaining(Array.map(replacements, (child) => child.worker))
      )

      expect(yield* db.select().from(ledger)).toHaveLength(probes.length)
      yield* db.insert(gates).values({ phase: "settle" })

      const receipts = yield* waitFor(
        "all submissions",
        db.select().from(submissions),
        keys.length * slots.length
      )

      const services = Layer.merge(Jobs.client(Deliver), Jobs.Admin.layer).pipe(
        Layer.provide(Postgres.layer(db))
      )

      yield* Effect.gen(function* () {
        yield* Effect.forEach(cancellations, (key) =>
          Effect.gen(function* () {
            const [receipt] = Array.filter(receipts, (row) => row.key === key)
            assert.isDefined(receipt)
            yield* Deliver.run(receipt.run).cancel
          })
        )

        yield* db.insert(gates).values({ phase: "drain" })

        const workers = [...survivors, ...replacements]

        yield* Effect.forEach(
          workers,
          ({ worker, exited }) =>
            Effect.map(exited, (exit) => expect(exit, worker).toEqual({ code: 0, signal: null })),
          { concurrency: "unbounded" }
        ).pipe(Effect.timeout("30 seconds"))

        yield* verify(
          db,
          active,
          Array.map(workers, (child) => child.worker)
        )
      }).pipe(Effect.provide(services))
    }).pipe(Effect.provide(Fixture.connect(instance)), Effect.timeout("90 seconds"))
  }).pipe(Effect.scoped)
)
