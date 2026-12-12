// @effect-diagnostics unstableApiUsage:off
import { Cause, Deferred, Effect, Exit, Fiber, Redacted } from "effect"
import { captureTrace } from "../../../../tests/core/worker/CaptureTrace.js"
import { Application } from "../../src/server/Services.js"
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
it.skipIf(!connectionString).each(["late", "missing"])(
  "keeps serving current until durable readiness with a %s first admission",
  async (admission) => {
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
      const trace = await Effect.runPromise(
        captureTrace(
          Event.run(
            config,
            Effect.void,
            Effect.gen(function* () {
              const app = yield* Application
              yield* read
              const missing = yield* Effect.result(
                app.authenticate(Redacted.make("ab".repeat(32)))
              )
              expect(missing._tag).toBe("Failure")
              const request = {
                sandbox: current.ref,
                requestId: "synthetic-private-request"
              }
              const denied = yield* Effect.result(
                app.receipt({ sandbox: current }, request)
              )
              expect(denied).toMatchObject({
                _tag: "Failure",
                failure: { code: "capability-unavailable" }
              })
              const repairs = yield* SyntheticRepairs
              expect((yield* repairs.receipt({ sandbox: current }, request))._tag).toBe(
                "OutcomeUnknown"
              )
              const sql = yield* SqlClient
              return yield* sql.unsafe("SELECT $1::integer /* synthetic_sql_canary */", [
                "synthetic_error_canary"
              ])
            }),
            definitions
          )
        )
      )
      expect(Exit.isFailure(trace.exit)).toBe(true)
      const reads = trace.spans.filter(
        (span) =>
          span.parentSpanId === trace.parent.spanId &&
          span.attributes.some(
            (attribute) => attribute.key === "playground.native.outcome"
          )
      )
      expect(reads.length).toBeGreaterThanOrEqual(3)
      expect(
        reads.some((span) =>
          span.attributes.some((attribute) => attribute.value.stringValue === "unknown")
        )
      ).toBe(true)
      expect(trace.bytes).not.toContain(schema)
      expect(trace.bytes).not.toContain(current.ref.sandboxId)
      expect(trace.bytes).not.toContain("synthetic-private-request")
      const operator = trace.spans.find((span) => span.name === "Operators.receipt")
      expect(operator).toMatchObject({
        parentSpanId: trace.parent.spanId,
        events: [],
        attributes: [{ key: "playground.outcome", value: { stringValue: "failure" } }]
      })
      // The core also probes the client in a separate jobs-owned transaction.
      const transactions = trace.spans.filter(
        (span) =>
          span.name === "sql.transaction" &&
          span.attributes.some((attr) => attr.key === "playground.native.outcome")
      )
      expect(transactions).toHaveLength(2)
      for (const owner of [operator!, trace.parent]) {
        const tx = transactions.find((span) => span.parentSpanId === owner.spanId)
        expect(tx).toBeDefined()
        expect(
          trace.spans.some(
            (span) =>
              span.parentSpanId === tx!.spanId &&
              span.attributes.some((attr) => attr.key === "playground.native.outcome") &&
              span.attributes.some((attr) => attr.key === "effect.sql.method")
          )
        ).toBe(true)
      }
      expect(trace.bytes).not.toMatch(
        /synthetic_(sql|error)_canary|db\.query\.text|exception\.(message|stacktrace)/
      )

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
          let delayed!: ReturnType<typeof repairs.execute>
          let rejection!: ReturnType<typeof repairs.receipt>
          const inFlight = yield* tick.pipe(
            Effect.provideService(SyntheticRepairs, {
              ...repairs,
              execute: (access, command) => {
                delayed = repairs.execute(access, command)
                rejection = Effect.succeed({
                  _tag: "Rejected" as const,
                  sandbox: command.sandbox,
                  requestId: command.requestId,
                  jobId: command.jobId,
                  reason: "resolution-conflict" as const
                })
                return Deferred.succeed(entered, undefined).pipe(
                  Effect.andThen(Deferred.await(resume)),
                  Effect.as({
                    _tag: "OutcomeUnknown" as const,
                    sandbox: command.sandbox,
                    requestId: command.requestId
                  })
                )
              }
            }),
            Effect.forkScoped
          )
          yield* Deferred.await(entered)
          expect((yield* read).ref).toEqual(current.ref)
          const lookupOnly = tick.pipe(
            Effect.provideService(SyntheticRepairs, {
              ...repairs,
              execute: () => Effect.die("unexpected replay before admission")
            })
          )
          expect(yield* lookupOnly).toMatchObject({ showcase: "outcome-unknown" })
          expect(
            yield* tick.pipe(
              Effect.provideService(SyntheticRepairs, {
                ...repairs,
                receipt: () => rejection
              })
            )
          ).toEqual({ phase: "preparing", id: candidate, showcase: "rejected" })
          yield* Deferred.succeed(resume, undefined)
          expect(yield* Fiber.join(inFlight)).toEqual({
            phase: "preparing",
            id: candidate,
            showcase: "outcome-unknown"
          })
          expect(yield* lookupOnly).toMatchObject({ showcase: "outcome-unknown" })
          const sql = yield* SqlClient
          for (const table of ["repair_admission", "repair_receipts"]) {
            expect(
              yield* sql.unsafe(
                `SELECT 1 FROM "${schema}"."${table}" WHERE sandbox_id=$1`,
                [candidate]
              )
            ).toHaveLength(0)
          }
          if (admission === "missing") {
            const olderSeeds = yield* sql.unsafe(
              `UPDATE "${schema}".jobs j SET created_at=created_at-600001
               FROM "${schema}".associations a WHERE j.id=a.job_id AND a.sandbox_id=$1
               AND j.kind='playground.synthetic-document-export' AND j.slot='private-data-export' RETURNING j.id`,
              [candidate]
            )
            expect(olderSeeds.length).toBeGreaterThan(0)
            expect(yield* lookupOnly).toMatchObject({ showcase: "outcome-unknown" })
            const aged = yield* sql.unsafe(
              `UPDATE "${schema}".jobs j SET created_at=created_at-600001
               FROM "${schema}".associations a WHERE j.id=a.job_id AND a.sandbox_id=$1
               AND j.operation='playground.synthetic-showcase' AND j.slot='encrypted-document' RETURNING j.id`,
              [candidate]
            )
            expect(aged).toHaveLength(1)
            expect(yield* lookupOnly).toEqual({ phase: "retired" })
            return
          }
          // The original request finally arrives. Its response is never
          // delivered to the generator, which can only consult the receipt.
          expect((yield* delayed)._tag).toBe("Committed")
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
      if (admission === "missing") {
        expect(await pointer()).toEqual({
          current_id: current.ref.sandboxId,
          candidate_id: null
        })
        expect((await run(read)).ref).toEqual(current.ref)
        return
      }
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
