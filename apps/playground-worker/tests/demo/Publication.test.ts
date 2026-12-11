// @effect-diagnostics unstableApiUsage:off
import { Cause, Deferred, Effect, Exit, Fiber } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { Pool } from "pg"
import { expect, it } from "vitest"
import * as Drain from "effect-jobs/JobWorker"
import { PlaygroundError } from "@effect-jobs/playground-contracts/Services"
import * as DemoHttp from "../../src/demo/Http.js"
import * as Demo from "../../src/demo/Manager.js"
import * as Event from "../../src/execution/Event.js"
import * as Executor from "../../src/execution/Executor.js"
import * as Reconciliation from "../../src/execution/RepairReconciliation.js"
import { SyntheticRepairs } from "../../src/persistence/commands/RepairPersistence.js"
import { migrations } from "../../src/persistence/MigrationRegistry.js"
import { definitions } from "../scenarios/Setup.js"
import { migrationCommand } from "../repairs/PostgreSqlQualification.js"

const connectionString = process.env.DEMO_TEST_PG_URL
it.skipIf(!connectionString)(
  "publishes the ready candidate once and keeps serving current during uncertain preparation",
  async () => {
    const schema = `demo_publication_${crypto.randomUUID().replaceAll("-", "")}`
    const config = {
      connectionString: connectionString!,
      schema,
      encryptionKey: "11".repeat(32),
      fingerprintKey: "22".repeat(32),
      cursorKey: "33".repeat(32)
    }
    const pool = new Pool({
      connectionString,
      connectionTimeoutMillis: 5000,
      statement_timeout: 5000
    })
    const run = <A, E>(body: Parameters<typeof Event.run<A, E>>[2]) =>
      Effect.runPromise(
        Event.run(config, Effect.void, body, definitions).pipe(
          Effect.timeout("10 seconds")
        )
      )
    const tick = Demo.tick(schema)
    const read = DemoHttp.readyCurrent(schema)
    const pointer = async () =>
      (await pool.query(`SELECT current_id,candidate_id FROM "${schema}".demo_control`))
        .rows[0]
    const drain = Effect.gen(function* () {
      for (const queue of Executor.queues) {
        yield* Drain.drain(queue, {
          maxJobs: Executor.limits.claimLimit,
          recoveryLimit: Executor.limits.recoveryLimit
        })
      }
    })
    const reconcile = Reconciliation.run(schema, { limit: 50 })
    const lock = await pool.connect()
    try {
      await pool.query(`CREATE SCHEMA "${schema}"`)
      for (const migration of migrations(schema)) {
        await pool.query(migrationCommand(migration.sql))
      }
      expect((await run(tick)).phase).toBe("preparing")
      await run(drain)
      expect(await run(tick)).toMatchObject({ phase: "preparing", showcase: "committed" })
      expect((await pointer()).current_id).toBeNull()
      await expect(run(read)).rejects.toBeDefined()
      await run(drain)
      await run(reconcile)
      expect((await run(tick)).phase).toBe("published")
      const current = await run(read)

      await pool.query(`UPDATE "${schema}".demo_control SET rotate_at=0`)
      expect((await run(tick)).phase).toBe("preparing")
      const candidate = (await pointer()).candidate_id
      await run(drain)

      // Exercise read admission on a SELECT-only transaction while another
      // connection holds the current sandbox row lock.
      await lock.query("BEGIN")
      await lock.query(
        `SELECT sandbox_id FROM "${schema}".sandboxes WHERE sandbox_id=$1 FOR UPDATE`,
        [current.ref.sandboxId]
      )
      try {
        const view = await run(
          Effect.gen(function* () {
            const sql = yield* SqlClient
            return yield* sql.withTransaction(
              Effect.gen(function* () {
                yield* sql.unsafe("SET TRANSACTION READ ONLY")
                return yield* read
              })
            )
          })
        )
        expect(view.ref).toEqual(current.ref)
      } finally {
        await lock.query("ROLLBACK")
      }

      // Reply fault controls at the trusted port. Neither reveals a command,
      // identifier or reason through the tick's bounded showcase status.
      await run(
        Effect.gen(function* () {
          const repairs = yield* SyntheticRepairs
          const entered = yield* Deferred.make<void>()
          const resume = yield* Deferred.make<void>()
          const inFlight = yield* tick.pipe(
            Effect.provideService(SyntheticRepairs, {
              ...repairs,
              execute: (_access, command) =>
                Deferred.succeed(entered, undefined).pipe(
                  Effect.andThen(Deferred.await(resume)),
                  Effect.as({
                    _tag: "Rejected" as const,
                    sandbox: command.sandbox,
                    requestId: command.requestId,
                    jobId: command.jobId,
                    reason: "resolution-conflict" as const
                  })
                )
            }),
            Effect.forkScoped
          )
          yield* Deferred.await(entered)
          expect((yield* read).ref).toEqual(current.ref)
          yield* Deferred.succeed(resume, undefined)
          expect(yield* Fiber.join(inFlight)).toEqual({
            phase: "preparing",
            id: candidate,
            showcase: "rejected"
          })

          // A real committed repair whose reply is unconfirmed retains its
          // durable admission. Subsequent ticks must look it up, never execute again.
          const unknown = yield* tick.pipe(
            Effect.provideService(SyntheticRepairs, {
              ...repairs,
              execute: (access, command) =>
                repairs.execute(access, command).pipe(
                  Effect.as({
                    _tag: "OutcomeUnknown" as const,
                    sandbox: command.sandbox,
                    requestId: command.requestId
                  })
                )
            })
          )
          expect(unknown).toEqual({
            phase: "preparing",
            id: candidate,
            showcase: "outcome-unknown"
          })
          const failed = yield* tick.pipe(
            Effect.provideService(SyntheticRepairs, {
              ...repairs,
              receipt: () => Effect.fail(new PlaygroundError({ code: "unavailable" }))
            }),
            Effect.exit
          )
          expect(Exit.isFailure(failed) && Cause.hasFails(failed.cause)).toBe(true)
          const observed = yield* tick.pipe(
            Effect.provideService(SyntheticRepairs, {
              ...repairs,
              execute: () => Effect.die("unexpected replay")
            })
          )
          expect(observed).toMatchObject({ phase: "preparing", showcase: "committed" })
          expect((yield* read).ref).toEqual(current.ref)
        }).pipe(Effect.scoped)
      )
      expect(await pointer()).toEqual({
        current_id: current.ref.sandboxId,
        candidate_id: candidate
      })
      await run(drain)
      expect((await run(tick)).phase).toBe("preparing")
      await run(reconcile)
      const attempts = await Promise.all([run(tick), run(tick)])
      expect(attempts.filter((attempt) => attempt.phase === "published")).toEqual([
        { phase: "published", id: candidate }
      ])
      expect((await run(read)).ref.sandboxId).toBe(candidate)
      expect(await pointer()).toEqual({ current_id: candidate, candidate_id: null })
      const { rows } = await pool.query(
        `SELECT count(*)::int AS n FROM "${schema}".associations a JOIN "${schema}".jobs j ON j.id=a.job_id
         WHERE a.sandbox_id=$1 AND j.state IN ('Pending','RetryScheduled')`,
        [current.ref.sandboxId]
      )
      expect(rows[0].n).toBeGreaterThan(0)
    } finally {
      lock.release()
      try {
        await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`)
      } finally {
        await pool.end()
      }
    }
  },
  30_000
)
