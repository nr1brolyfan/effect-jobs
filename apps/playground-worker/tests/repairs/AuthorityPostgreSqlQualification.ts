// @effect-diagnostics unstableApiUsage:off
import assert from "node:assert/strict"
import type * as Pg from "@effect/sql-pg/PgClient"
import { Cause, Effect, Exit, Schema } from "effect"
import { SandboxRef } from "@effect-jobs/playground-contracts/Sandbox"
import type { SandboxAccess } from "@effect-jobs/playground-contracts/Sandbox"
import { PlaygroundError } from "@effect-jobs/playground-contracts/Services"
import * as Authority from "../../src/persistence/authority/PostgreSqlAuthority.js"
import * as Operator from "../../src/persistence/authority/PostgreSqlOperatorTransactions.js"
import * as Repair from "../../src/persistence/authority/PostgreSqlRepairTransactions.js"
import * as CommandPersistence from "../../src/persistence/commands/Persistence.js"
import { CommandTransactions } from "../../src/persistence/commands/Transactions.js"
import * as Tables from "../../src/persistence/authority/Schema.js"
import * as RepairSchema from "../../src/persistence/commands/RepairSchema.js"
import * as Fixtures from "./Fixtures.js"

// Called only in the owning qualification's fresh, migrated namespace.
export const qualify = (client: Pg.PgClient, schema: string) =>
  Effect.gen(function* () {
    const t = Tables.relations(schema)
    const repair = RepairSchema.relations(schema)
    const sql = client.unsafe
    const services = yield* Authority.make(schema, client)
    const operators = yield* Operator.make(schema)
    const repairs = yield* Repair.make(schema)
    const commands = yield* CommandPersistence.make.pipe(
      Effect.provideService(CommandTransactions, services.transactions)
    )
    const seed = (id: string) =>
      Effect.gen(function* () {
        const ref = Schema.decodeSync(SandboxRef)({ sandboxId: id, generation: 1 })
        const [row] = yield* sql<{ expires_at: string }>(
          `INSERT INTO ${t.sandboxes}(sandbox_id,generation,expires_at,credential_hash) VALUES ($1,1,floor(extract(epoch FROM clock_timestamp())*1000)::bigint+3600000,$1) RETURNING expires_at`,
          [id]
        )
        return {
          sandbox: {
            ref,
            expiresAt: Number(row!.expires_at),
            capabilities: {
              runScenario: true,
              resetSandbox: true,
              retryJob: true,
              cancelJob: true,
              redriveJob: true
            }
          }
        } satisfies SandboxAccess
      })
    const expectFailure = <A, E, R>(
      effect: Effect.Effect<A, E, R>,
      code: PlaygroundError["code"]
    ) =>
      Effect.gen(function* () {
        const exit = yield* Effect.exit(effect)
        assert.ok(Exit.isFailure(exit), `Expected ${code}, got success`)
        const [reason] = exit.cause.reasons
        assert.equal(exit.cause.reasons.length, 1)
        assert.ok(reason && Cause.isFailReason(reason))
        assert.ok(reason.error instanceof PlaygroundError)
        assert.equal(reason.error.code, code)
      })
    const commandCount = (table: string, sandboxId: string) =>
      sql<{ n: string }>(`SELECT count(*) AS n FROM ${table} WHERE sandbox_id=$1`, [
        sandboxId
      ]).pipe(Effect.map((rows) => Number(rows[0]!.n)))

    const original = yield* seed("authority-history")
    const reset = { sandbox: original.sandbox.ref, requestId: "reset-history" }
    const accepted = yield* commands.reset(original, reset)
    assert.ok(accepted._tag === "Committed")
    const current = { sandbox: { ...original.sandbox, ref: accepted.current } }
    const before = yield* commandCount(t.admission, reset.sandbox.sandboxId)
    yield* expectFailure(
      commands.reset(current, { ...reset, requestId: "stale-reset" }),
      "stale-generation"
    )
    yield* expectFailure(
      commands.run(current, {
        ...reset,
        requestId: "stale-run",
        scenario: "success",
        count: 1
      }),
      "stale-generation"
    )
    assert.equal(
      yield* commandCount(t.admission, reset.sandbox.sandboxId),
      before,
      "Stale requests consumed admission"
    )
    assert.deepEqual(yield* commands.resetReceipt(current, reset), accepted)
    assert.deepEqual(yield* commands.reset(current, reset), accepted)
    assert.equal(yield* commandCount(t.admission, reset.sandbox.sandboxId), before)

    // The trigger holds an actual staged write until PostgreSQL's clock reaches
    // expiry. The sequence survives rollback and proves the write was reached.
    const sequence = `"${schema}"."expiry_probe_sequence"`
    const wait = `"${schema}"."expiry_probe_wait"`
    yield* sql(`CREATE SEQUENCE ${sequence}`)
    yield* sql(`CREATE FUNCTION ${wait}() RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE deadline bigint;
      BEGIN
        SELECT expires_at INTO STRICT deadline FROM ${t.sandboxes} WHERE sandbox_id=NEW.sandbox_id;
        PERFORM nextval('${sequence}');
        PERFORM pg_sleep(GREATEST(0, deadline / 1000.0 - extract(epoch FROM clock_timestamp())));
        RETURN NEW;
      END $$`)
    const readSequence = sql<{ last_value: string; is_called: boolean }>(
      `SELECT last_value, is_called FROM ${sequence}`
    )
    const expireOn = <A, E, R>(
      access: SandboxAccess,
      target: string,
      event: "INSERT" | "UPDATE OF viewer_until",
      operation: Effect.Effect<A, E, R>,
      when = ""
    ) =>
      Effect.gen(function* () {
        const [initial] = yield* readSequence
        yield* sql(`CREATE TRIGGER expiry_probe AFTER ${event} ON ${target}
          FOR EACH ROW ${when} EXECUTE FUNCTION ${wait}()`)
        yield* sql(
          `UPDATE ${t.sandboxes} SET expires_at=floor(extract(epoch FROM clock_timestamp())*1000)::bigint+1500 WHERE sandbox_id=$1`,
          [access.sandbox.ref.sandboxId]
        )
        yield* expectFailure(operation, "sandbox-expired").pipe(
          Effect.ensuring(
            sql(`DROP TRIGGER expiry_probe ON ${target}`).pipe(Effect.orDie)
          )
        )
        const [final] = yield* readSequence
        assert.equal(final?.is_called, true)
        assert.equal(
          Number(final?.last_value),
          Number(initial?.last_value) + (initial?.is_called ? 1 : 0)
        )
      })
    const described = yield* seed("authority-expiry-describe")
    yield* expireOn(
      described,
      t.sandboxes,
      "UPDATE OF viewer_until",
      services.authority.describe(described)
    )
    const [viewer] = yield* sql<{ viewer_until: string; retained_jobs: string }>(
      `SELECT viewer_until, retained_jobs FROM ${t.sandboxes} WHERE sandbox_id=$1`,
      [described.sandbox.ref.sandboxId]
    )
    assert.equal(Number(viewer?.viewer_until), 0)
    assert.equal(Number(viewer?.retained_jobs), 0)
    assert.equal(yield* commandCount(t.admission, described.sandbox.ref.sandboxId), 0)
    assert.equal(yield* commandCount(t.associations, described.sandbox.ref.sandboxId), 0)

    const scenario = yield* seed("authority-expiry-scenario-admission")
    yield* expireOn(
      scenario,
      t.admission,
      "INSERT",
      commands.run(scenario, {
        sandbox: scenario.sandbox.ref,
        requestId: "first-run",
        scenario: "success",
        count: 1
      })
    )
    assert.equal(
      yield* commandCount(t.admission, scenario.sandbox.ref.sandboxId),
      0,
      "Expired scenario admission committed"
    )

    const resetting = yield* seed("authority-expiry-reset-receipt")
    const resettingRef = resetting.sandbox.ref
    const [jobsBefore] = yield* sql(`SELECT count(*) AS n FROM ${t.jobs}`)
    yield* expireOn(
      resetting,
      t.receipts,
      "INSERT",
      commands.reset(resetting, {
        sandbox: resettingRef,
        requestId: "first-reset"
      }),
      "WHEN (NEW.request_id = 'first-reset')"
    )
    const [jobsAfter] = yield* sql(`SELECT count(*) AS n FROM ${t.jobs}`)
    assert.deepEqual(jobsAfter, jobsBefore)
    const [sandbox] = yield* sql<{ generation: string; retained_jobs: string }>(
      `SELECT generation, retained_jobs FROM ${t.sandboxes} WHERE sandbox_id=$1`,
      [resettingRef.sandboxId]
    )
    assert.equal(Number(sandbox?.generation), resettingRef.generation)
    assert.equal(Number(sandbox?.retained_jobs), 0)
    assert.equal(yield* commandCount(t.admission, resettingRef.sandboxId), 1)
    for (const table of [t.associations, t.audit, t.receipts]) {
      assert.equal(yield* commandCount(table, resettingRef.sandboxId), 0)
    }

    const operating = yield* seed("authority-expiry-operator-admission")
    const operator = {
      sandbox: operating.sandbox.ref,
      requestId: "first-operator",
      jobId: Fixtures.sourceId,
      action: "cancel",
      expectedState: "Pending",
      expectedLifecycleVersion: 0
    } as const
    const noBody = () => Effect.die("Admission must fail before invoking the body")
    yield* expireOn(
      operating,
      t.admission,
      "INSERT",
      operators.owned(operating, operator, noBody)
    )
    assert.equal(
      yield* commandCount(t.admission, operating.sandbox.ref.sandboxId),
      0,
      "Expired operator admission committed"
    )

    const repairing = yield* seed("authority-expiry-repair-admission")
    yield* expireOn(
      repairing,
      repair.admission,
      "INSERT",
      repairs.owned(
        repairing,
        { ...Fixtures.command, sandbox: repairing.sandbox.ref },
        "a".repeat(64),
        noBody
      )
    )
    assert.equal(
      yield* commandCount(repair.admission, repairing.sandbox.ref.sandboxId),
      0
    )

    const operatorReceipt = yield* seed("authority-expiry-operator-receipt")
    const cancel = { ...operator, sandbox: operatorReceipt.sandbox.ref }
    yield* expireOn(
      operatorReceipt,
      t.receipts,
      "INSERT",
      operators.owned(operatorReceipt, cancel, (tx) =>
        tx.save({
          _tag: "Rejected",
          sandbox: cancel.sandbox,
          requestId: cancel.requestId,
          action: cancel.action,
          jobId: cancel.jobId,
          reason: "not-found"
        })
      )
    )
    assert.equal(yield* commandCount(t.admission, cancel.sandbox.sandboxId), 1)
    assert.equal(yield* commandCount(t.receipts, cancel.sandbox.sandboxId), 0)

    const repairReceipt = yield* seed("authority-expiry-repair-receipt")
    const redrive = { ...Fixtures.command, sandbox: repairReceipt.sandbox.ref }
    yield* expireOn(
      repairReceipt,
      repair.receipts,
      "INSERT",
      repairs.owned(repairReceipt, redrive, "b".repeat(64), (tx) =>
        tx.save({
          _tag: "Rejected",
          sandbox: redrive.sandbox,
          requestId: redrive.requestId,
          jobId: redrive.jobId,
          reason: "not-found"
        })
      )
    )
    assert.equal(yield* commandCount(repair.admission, redrive.sandbox.sandboxId), 1)
    assert.equal(yield* commandCount(repair.receipts, redrive.sandbox.sandboxId), 0)

    return [
      "stale first scenario/reset submissions consume no admission; exact historical reset receipt remains readable",
      "real DB-time expiry rolls back viewer renewal and starter effects",
      "real DB-time expiry rolls back first scenario/operator/repair admission",
      "real DB-time expiry rolls back reset generation, seed, quota, associations, audit and receipt; first admission remains",
      "real DB-time expiry rolls back operator/repair rejection receipts; first admission remains"
    ]
  })
