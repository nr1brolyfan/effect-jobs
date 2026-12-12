import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { symlinkSync, unlinkSync } from "node:fs"
import { Effect, Exit, Cause, Schema } from "effect"
import * as PgClient from "@effect/sql-pg/PgClient"
import { and, eq, like } from "drizzle-orm"
import { pgTable, text, integer } from "drizzle-orm/pg-core"
import * as Producer from "effect-jobs/JobProducer"
import { JobPersistenceError } from "effect-jobs/JobEnqueue"
import {
  Database,
  PersistenceLayer
} from "../../examples/docs/orders/packages/database/src/Database.js"
import { ProducerLayer } from "../../examples/docs/orders/apps/api/src/main.js"
import {
  orders,
  orderReceipts,
  invoices,
  syntheticMail,
  jobTables
} from "../../examples/docs/orders/packages/database/src/schema.js"
import { migrationSql } from "../../examples/docs/orders/packages/database/src/Migrations.js"
import {
  placeOrderIdempotent as placeOrder,
  readOrderReceipt
} from "../../examples/docs/orders/apps/api/src/orders/PlaceOrderIdempotent.js"
import { placeOrder as createOrder } from "../../examples/docs/orders/apps/api/src/orders/PlaceOrder.js"
import { placeOrder as placeOrderDirect } from "../../examples/docs/orders/apps/api/src/orders/Orders.js"
import {
  TransactionalEmails,
  EmailUnavailable
} from "../../examples/docs/orders/apps/api/src/orders/TransactionalEmails.js"
import { placeOrderWithInvoice } from "../../examples/docs/orders/apps/api/src/orders/PlaceOrderWithInvoice.js"
import { createInvoice } from "../../examples/docs/orders/apps/worker/src/orders/jobs/CreateInvoice.js"
import {
  drainOrders,
  drainConfirmations,
  WorkerApplicationLayer
} from "../../examples/docs/orders/apps/worker/src/main.js"
import {
  OrderJobs,
  OrderPolicy
} from "../../examples/docs/orders/packages/orders/src/contracts/jobs.js"
import * as Scenarios from "../../examples/docs/orders/apps/api/src/orders/SubmissionScenarios.js"
import { matchesSubmission } from "../../examples/docs/orders/apps/api/src/orders/OrderSubmission.js"
import { ApiDefinitions } from "../../examples/docs/orders/apps/api/src/orders/Definitions.js"
import { urgentResend } from "../../examples/docs/orders/apps/api/src/orders/InvoiceDelivery.js"
// Native SQL APIs are intentionally pinned to Effect 4.1.3 by this qualification.
// @effect-diagnostics unstableApiUsage:off
// Disposable owned PG only. Executes the exact compiled canonical application.

const { qualifyBindings } = (await import(
  new URL("./Bindings.ts", import.meta.url).href
)) as typeof import("./Bindings.js")

// Predicate controls independently cover absent rows, every field and both choices.
const retained = {
  operationId: "guard",
  orderId: "guard",
  sku: "book",
  quantity: 1,
  invoiceRequested: true
}
const submission = { operationId: "guard", orderId: "guard", sku: "book", quantity: 1 }
assert.equal(matchesSubmission(retained, submission, true), true)
assert.equal(matchesSubmission(undefined, submission, true), false)
assert.equal(matchesSubmission(retained, submission, false), false)
assert.equal(
  matchesSubmission({ ...retained, invoiceRequested: false }, submission, true),
  false
)
assert.equal(
  matchesSubmission({ ...retained, invoiceRequested: false }, submission, false),
  true
)
for (const changed of [
  { operationId: "other" },
  { orderId: "other" },
  { sku: "other" },
  { quantity: 2 }
]) {
  assert.equal(matchesSubmission({ ...retained, ...changed }, submission, true), false)
}

const port = Number(process.env.DOCS_TEST_PG_PORT)
assert(Number.isInteger(port) && port > 0)
const ClientLayer = PgClient.layer({
  host: "127.0.0.1",
  port,
  username: "postgres",
  database: "postgres",
  connectTimeout: "2 seconds",
  idleTimeout: "2 seconds",
  startupParameters: {
    statement_timeout: "2000",
    lock_timeout: "1000",
    idle_in_transaction_session_timeout: "5000"
  }
})
const withWorker = Effect.provide(WorkerApplicationLayer)
const audit = pgTable("order_transaction_audit", {
  tableName: text("table_name").notNull(),
  pid: integer("pid").notNull(),
  xid: text("xid").notNull()
})
const input = {
  operationId: "submission-1",
  orderId: "order-1",
  sku: "book",
  quantity: 1
}
const failure = <A, E>(exit: Exit.Exit<A, E>, tag: string) => {
  assert(Exit.isFailure(exit))
  assert.equal(
    Schema.decodeUnknownSync(Schema.Struct({ _tag: Schema.String }))(
      Cause.squash(exit.cause)
    )._tag,
    tag
  )
}
await Effect.runPromise(
  Effect.gen(function* () {
    const pg = yield* PgClient.PgClient
    for (const statement of migrationSql.split(";").filter((part) => part.trim())) {
      yield* pg.unsafe(statement)
    }
    // DDL instrumentation, never an application-query substitution.
    yield* pg.unsafe(
      "CREATE TABLE order_transaction_audit (table_name text NOT NULL, pid integer NOT NULL, xid text NOT NULL)"
    )
    yield* pg.unsafe(
      `CREATE FUNCTION order_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO order_transaction_audit VALUES (TG_TABLE_NAME, pg_backend_pid(), txid_current()::text); RETURN NEW; END $$`
    )
    for (const table of [
      "orders",
      "jobs",
      "job_payloads",
      "order_receipts",
      "invoices",
      "synthetic_mail"
    ]) {
      yield* pg.unsafe(
        `CREATE TRIGGER order_audit AFTER INSERT ON ${table} FOR EACH ROW EXECUTE FUNCTION order_audit()`
      )
    }
    yield* Effect.gen(function* () {
      const { PlaceOrder } = yield* ApiDefinitions
      const { SendInvoice } = yield* OrderJobs
      const db = yield* Database
      const counts = Effect.gen(function* () {
        return yield* Effect.forEach(
          [
            orders,
            jobTables.jobs,
            jobTables.payloads,
            orderReceipts,
            invoices,
            syntheticMail,
            audit
          ],
          (table) =>
            db
              .select()
              .from(table)
              .pipe(Effect.map((rows) => rows.length))
        )
      })
      // External trust boundary: reject before any transaction writes.
      assert(
        Exit.isFailure(yield* placeOrder({ ...input, quantity: "1" }).pipe(Effect.exit))
      )
      assert(
        Exit.isFailure(yield* placeOrder({ ...input, injected: true }).pipe(Effect.exit))
      )
      assert.deepEqual(yield* counts, [0, 0, 0, 0, 0, 0, 0])
      const first = yield* placeOrder(input)
      assert.equal(first._tag, "Inserted")
      const writes = yield* db.select().from(audit)
      assert.deepEqual(writes.map((r) => r.tableName).sort(), [
        "job_payloads",
        "jobs",
        "order_receipts",
        "orders"
      ])
      assert.equal(new Set(writes.map((r) => r.pid)).size, 1)
      assert.equal(new Set(writes.map((r) => r.xid)).size, 1)
      const duplicate = yield* placeOrder(input)
      assert.equal(duplicate._tag, "AlreadyPresent")
      assert.equal(duplicate.jobId, first.jobId)
      assert.deepEqual(yield* counts, [1, 1, 1, 1, 0, 0, 4])
      yield* drainConfirmations.pipe(withWorker)
      assert.equal((yield* db.select().from(syntheticMail)).length, 1)
      // Whole-operation semantics include fields absent from the job payload.
      for (const changed of [
        { sku: "different" },
        { quantity: 2 },
        { orderId: "different" }
      ]) {
        failure(
          yield* placeOrder({ ...input, ...changed }).pipe(Effect.exit),
          "OrderConflict"
        )
      }
      failure(yield* placeOrderWithInvoice(input).pipe(Effect.exit), "OrderConflict")
      failure(
        yield* placeOrder({ ...input, operationId: "other-operation" }).pipe(Effect.exit),
        "EffectDrizzleQueryError"
      )
      assert.deepEqual(yield* counts, [1, 1, 1, 1, 0, 1, 5])
      // Independent job semantic payload/catalog conflict under the SAME tuple.
      const conflictingProducer = yield* Producer.make(PlaceOrder.operation).pipe(
        Producer.withSlot("send-confirmation", SendInvoice, {
          queue: PlaceOrder.slots["send-confirmation"].queue
        })
      )
      failure(
        yield* pg
          .withTransaction(
            PlaceOrder.enqueue({
              slot: "send-confirmation",
              operationId: input.operationId,
              payload: { orderId: "changed" },
              policy: yield* OrderPolicy
            })
          )
          .pipe(Effect.exit),
        "JobIntegrityConflict"
      )
      failure(
        yield* pg
          .withTransaction(
            conflictingProducer.enqueue({
              slot: "send-confirmation",
              operationId: input.operationId,
              payload: { invoiceId: input.orderId },
              policy: yield* OrderPolicy
            })
          )
          .pipe(Effect.exit),
        "JobIntegrityConflict"
      )
      // Enqueue outside ambient owner fails without business or job writes.
      failure(
        yield* PlaceOrder.enqueue({
          slot: "send-confirmation",
          operationId: "missing-owner",
          payload: { orderId: "missing" },
          policy: yield* OrderPolicy
        }).pipe(Effect.exit),
        "JobPersistenceError"
      )
      // Last-write rejection must roll back ALL business/job/payload writes.
      yield* pg.unsafe(
        "ALTER TABLE order_receipts ADD CONSTRAINT reject_rollback CHECK (operation_id <> 'rollback')"
      )
      const before = yield* counts
      failure(
        yield* placeOrderWithInvoice({
          ...input,
          operationId: "rollback",
          orderId: "rollback"
        }).pipe(Effect.exit),
        "EffectDrizzleQueryError"
      )
      assert.deepEqual(yield* counts, before)
      assert.deepEqual(yield* readOrderReceipt("rollback"), [])
      // Concurrent matching submission: one order, two distinct consequences.
      const expanded = { ...input, operationId: "expanded", orderId: "expanded" }
      const concurrent = yield* Effect.forEach(
        [0, 1],
        () => placeOrderWithInvoice(expanded),
        { concurrency: 2 }
      )
      assert.equal(concurrent[0]!.confirmation.jobId, concurrent[1]!.confirmation.jobId)
      assert.equal(concurrent[0]!.invoice.jobId, concurrent[1]!.invoice.jobId)
      assert.notEqual(concurrent[0]!.confirmation.jobId, concurrent[0]!.invoice.jobId)
      assert.equal(
        (yield* db
          .select()
          .from(jobTables.jobs)
          .where(eq(jobTables.jobs.operationId, "expanded"))).length,
        2
      )
      assert.deepEqual(
        (yield* db
          .select()
          .from(jobTables.jobs)
          .where(eq(jobTables.jobs.operationId, "expanded")))
          .map((j) => j.slot)
          .sort(),
        ["create-invoice", "send-confirmation"]
      )
      // Dependence is explicit application code, repeatable even concurrently.
      const handoffs = yield* Effect.forEach([0, 1], () => createInvoice("expanded"), {
        concurrency: 2
      }).pipe(withWorker)
      assert.equal(handoffs[0]!.jobId, handoffs[1]!.jobId)
      const [invoice] = yield* db.select().from(invoices)
      assert(invoice)
      assert.equal(invoice.orderId, "expanded")
      assert(invoice)
      assert.equal(invoice.deliveryJobId, handoffs[0]!.jobId)
      const auditRows = yield* db.select().from(audit)
      const handoffXid = auditRows.find((r) => r.tableName === "invoices")!.xid
      const handoffWrites = auditRows.filter((r) => r.xid === handoffXid)
      assert.deepEqual(handoffWrites.map((r) => r.tableName).sort(), [
        "invoices",
        "job_payloads",
        "jobs"
      ])
      assert.equal(new Set(handoffWrites.map((r) => r.pid)).size, 1)
      assert.equal(new Set(handoffWrites.map((r) => r.xid)).size, 1)
      // Reject LAST invoice write: no delivery job/payload or invoice survives.
      yield* placeOrderWithInvoice({
        ...input,
        operationId: "handoff-rollback",
        orderId: "handoff-rollback"
      })
      yield* pg.unsafe(
        "ALTER TABLE invoices ADD CONSTRAINT reject_handoff CHECK (order_id <> 'handoff-rollback')"
      )
      const beforeHandoff = yield* counts
      assert(
        Exit.isFailure(
          yield* createInvoice("handoff-rollback").pipe(withWorker, Effect.exit)
        )
      )
      assert.deepEqual(yield* counts, beforeHandoff)
      yield* pg.unsafe("ALTER TABLE invoices DROP CONSTRAINT reject_handoff")
      // Synthetic acknowledgement loss AFTER durable real COMMIT. No network claim.
      let calls = 0
      const unknown = new JobPersistenceError({
        reason: "storage-failure",
        commitKnowledge: "Unknown"
      })
      const lostClient = {
        ...pg,
        /** @template A, E, R @param {Effect.Effect<A, E, R>} body */
        withTransaction: <A, E, R>(body: Effect.Effect<A, E, R>) => {
          calls++
          return pg.withTransaction(body).pipe(Effect.flatMap(() => Effect.fail(unknown)))
        }
      }
      const lost = yield* placeOrder({
        ...input,
        operationId: "lost",
        orderId: "lost"
      }).pipe(
        Effect.provideService(
          PgClient.PgClient,
          lostClient as unknown as PgClient.PgClient
        ),
        Effect.exit
      )
      assert(Exit.isFailure(lost))
      assert.equal(Cause.squash(lost.cause), unknown)
      assert.equal(calls, 1)
      const beforeReads = yield* counts
      assert.equal((yield* readOrderReceipt("lost")).length, 1)
      assert.deepEqual(yield* readOrderReceipt("absent"), [])
      assert.deepEqual(yield* counts, beforeReads, "reconciliation performs no writes")
      // Worker actually uses the canonical handlers and synthetic mail adapter.
      yield* drainOrders.pipe(withWorker)
      yield* drainOrders.pipe(withWorker)
      const mail = yield* db.select().from(syntheticMail)
      assert.equal(
        mail.length,
        6,
        "four confirmations and two synthetic invoice deliveries"
      )
      assert.equal((yield* db.select().from(invoices)).length, 2)
      assert.equal(new Set(mail.map((m) => m.deliveryKey)).size, 6)
      assert(
        mail
          .filter((m) => m.subject === "Synthetic order invoice")
          .every((m) => m.body.includes("SYNTHETIC PDF STAND-IN"))
      )
      const completed = yield* db.select().from(jobTables.jobs)
      assert(completed.every((j) => j.state === "Completed"))
      const beforeReplay = yield* counts
      yield* createInvoice("expanded").pipe(withWorker)
      yield* drainOrders.pipe(withWorker)
      assert.deepEqual(
        yield* counts,
        beforeReplay,
        "repeated completed handoff creates nothing"
      )
    }).pipe(Effect.provide(ProducerLayer))
  }).pipe(Effect.provide(ClientLayer))
)
console.log(
  "PASS: real PG same PID/xid, whole-operation validation/uniqueness/concurrent replay, job semantic/catalog conflict, absent ambient owner, last-write rollback, independent slots, repeatable dependent handoff + rollback, synthetic post-COMMIT Unknown with read-only receipt reconciliation, actual workers + synthetic delivery"
)

// Execute the installed CLI boundaries too, with only this disposable database.
const cliEnvironment = {
  ...process.env,
  DATABASE_URL: `postgres://postgres@127.0.0.1:${port}/postgres`,
  OPERATION_ID: "cli-submission",
  ORDER_ID: "cli-order",
  WITH_INVOICE: "false",
  WORKER_MODE: "confirmation"
}
const runCli = (env: NodeJS.ProcessEnv, ...args: string[]) => {
  const result = spawnSync(process.execPath, args, {
    env,
    encoding: "utf8",
    timeout: 30000
  })
  assert.ifError(result.error)
  assert.equal(result.signal, null)
  return result
}
const invoke = (env: NodeJS.ProcessEnv, ...args: string[]) => {
  const result = runCli(env, ...args)
  assert.equal(result.status, 0, `CLI ${args.join(" ")}: ${result.stderr}`)
}
const producerEntry = "dist/apps/api/src/main.js"
invoke(cliEnvironment, producerEntry)
invoke(cliEnvironment, "dist/apps/worker/src/main.js")
const expandedEnvironment = {
  ...cliEnvironment,
  OPERATION_ID: "cli-expanded",
  ORDER_ID: "cli-expanded",
  WITH_INVOICE: "true",
  WORKER_MODE: "drain"
}
invoke(expandedEnvironment, producerEntry)
invoke(expandedEnvironment, "dist/apps/worker/src/main.js")
invoke(expandedEnvironment, "dist/apps/worker/src/main.js")
const duplicate = runCli(cliEnvironment, producerEntry)
assert.equal(duplicate.status, 1)
const diagnostic = duplicate.stdout + duplicate.stderr
assert.match(diagnostic, /Order submission failed: database query rejected/)
assert.doesNotMatch(
  diagnostic,
  /cli-submission|cli-order|postgres:\/\/|insert into|params:|EffectDrizzleQueryError|orders_pkey|\bat\s+\S+/i
)
await Effect.runPromise(
  Effect.gen(function* () {
    const db = yield* Database
    assert.equal((yield* db.select().from(orders)).length, 6)
    assert.equal((yield* db.select().from(invoices)).length, 3)
    assert.equal((yield* db.select().from(syntheticMail)).length, 9)
    assert.equal((yield* db.select().from(orderReceipts)).length, 5)
    assert.equal((yield* db.select().from(jobTables.jobs)).length, 12)
  }).pipe(Effect.provide(PersistenceLayer), Effect.provide(ClientLayer))
)
console.log(
  "PASS: installed producer and worker CLI for both modes; duplicate exits nonzero with a bounded diagnostic and no extra writes"
)

await Effect.runPromise(
  Effect.gen(function* () {
    yield* Scenarios.twoConsequences
    yield* Scenarios.matchingReplay
    yield* Scenarios.businessConflict
    yield* Scenarios.payloadConflict
    yield* Scenarios.catalogConflict
  }).pipe(Effect.provide(ProducerLayer), Effect.provide(ClientLayer))
)
console.log(
  "PASS: exact canonical expandable scenarios and replay predicate negative controls"
)

// Beginner creation has a deliberately different duplicate contract from replay.
await Effect.runPromise(
  Effect.gen(function* () {
    const db = yield* Database
    const pg = yield* PgClient.PgClient
    const snapshot = Effect.forEach(
      [orders, jobTables.jobs, jobTables.payloads, orderReceipts, audit],
      (table) =>
        db
          .select()
          .from(table)
          .pipe(Effect.map((rows) => rows.length))
    )
    const fresh = {
      operationId: "beginner",
      orderId: "beginner",
      sku: "book",
      quantity: 1
    }
    const before = yield* snapshot
    const first = yield* createOrder(fresh)
    assert.equal(first._tag, "Inserted")
    const after = yield* snapshot
    assert.deepEqual(
      after,
      before.map((n, i) => n + [1, 1, 1, 0, 3][i]!)
    )
    const writes = (yield* db.select().from(audit)).slice(-3)
    assert.deepEqual(writes.map((row) => row.tableName).sort(), [
      "job_payloads",
      "jobs",
      "orders"
    ])
    assert.equal(new Set(writes.map((row) => row.pid)).size, 1)
    assert.equal(new Set(writes.map((row) => row.xid)).size, 1)
    for (const duplicate of [
      fresh,
      { ...fresh, orderId: "beginner-other" },
      { ...fresh, quantity: 2 }
    ]) {
      failure(yield* createOrder(duplicate).pipe(Effect.exit), "EffectDrizzleQueryError")
      assert.deepEqual(
        yield* snapshot,
        after,
        "duplicate rejects without any domain/job/audit writes"
      )
    }
    yield* pg.unsafe(
      "ALTER TABLE jobs ADD CONSTRAINT reject_beginner_enqueue CHECK (operation_id <> 'beginner-rollback')"
    )
    failure(
      yield* createOrder({
        ...fresh,
        operationId: "beginner-rollback",
        orderId: "beginner-rollback"
      }).pipe(Effect.exit),
      "JobPersistenceError"
    )
    assert.deepEqual(
      yield* snapshot,
      after,
      "enqueue failure rolls back order, job, payload and audit"
    )
    yield* pg.unsafe("ALTER TABLE jobs DROP CONSTRAINT reject_beginner_enqueue")
    // Execute the opening example too: successful send and failure after committed order.
    let sends = 0
    const direct = { ...fresh, operationId: "without-jobs", orderId: "without-jobs" }
    yield* placeOrderDirect(direct).pipe(
      Effect.provideService(
        TransactionalEmails,
        TransactionalEmails.of({
          sendOrderConfirmation: () =>
            Effect.sync(() => {
              sends++
            })
        })
      )
    )
    assert.equal(sends, 1)
    const failed = {
      ...fresh,
      operationId: "without-jobs-failed",
      orderId: "without-jobs-failed"
    }
    failure(
      yield* placeOrderDirect(failed).pipe(
        Effect.provideService(
          TransactionalEmails,
          TransactionalEmails.of({
            sendOrderConfirmation: () => Effect.fail(new EmailUnavailable())
          })
        ),
        Effect.exit
      ),
      "EmailUnavailable"
    )
    assert.equal(
      (yield* db.select().from(orders).where(eq(orders.operationId, failed.operationId)))
        .length,
      1
    )
    assert.equal(
      (yield* db
        .select()
        .from(jobTables.jobs)
        .where(eq(jobTables.jobs.operationId, failed.operationId))).length,
      0
    )
  }).pipe(Effect.provide(ProducerLayer), Effect.provide(ClientLayer))
)
console.log(
  "PASS: beginner same-client atomic create, duplicate rejection, enqueue rollback; opening without-jobs success/failure window; advanced replay remains independently qualified"
)

await Effect.runPromise(
  Effect.gen(function* () {
    yield* Scenarios.duplicateCreate
    yield* Scenarios.idempotentSubmissionReplay
  }).pipe(Effect.provide(ProducerLayer), Effect.provide(ClientLayer))
)
console.log(
  "PASS: exact beginner duplicate and advanced idempotent replay/conflict content scenarios"
)

// Fresh IDs distinguish import side effects from a successful CLI submission.
const linkedEntry = "orders-api.mjs"
symlinkSync(producerEntry, linkedEntry)
try {
  for (const { operationId, args, expected } of [
    {
      operationId: "imported",
      args: ["--input-type=module", "-e", 'await import("./orders-api.mjs")'],
      expected: [0, 0, 0]
    },
    { operationId: "direct", args: [producerEntry], expected: [1, 2, 1] },
    { operationId: "linked", args: [linkedEntry], expected: [1, 2, 1] }
  ]) {
    invoke(
      { ...expandedEnvironment, OPERATION_ID: operationId, ORDER_ID: operationId },
      ...args
    )
    const counts = await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* Database
        const order = yield* db
          .select()
          .from(orders)
          .where(eq(orders.operationId, operationId))
        const jobs = yield* db
          .select()
          .from(jobTables.jobs)
          .where(eq(jobTables.jobs.operationId, operationId))
        const receipts = yield* db
          .select()
          .from(orderReceipts)
          .where(eq(orderReceipts.operationId, operationId))
        return [order.length, jobs.length, receipts.length]
      }).pipe(Effect.provide(PersistenceLayer), Effect.provide(ClientLayer))
    )
    console.log(
      `Installed producer ${operationId}: orders/jobs/receipts ${counts.join("/")}`
    )
    assert.deepEqual(counts, expected, `producer ${operationId}: orders/jobs/receipts`)
  }
} finally {
  unlinkSync(linkedEntry)
}

// Drive the shipped worker CLI, including both delivery contracts and SQL
// failures at different boundaries. All schema changes are on disposable PG.
const withApplication = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.provide(ProducerLayer), Effect.provide(ClientLayer))
const workerEntry = "dist/apps/worker/src/main.js"
await Effect.runPromise(
  withApplication(
    Effect.gen(function* () {
      const pg = yield* PgClient.PgClient
      yield* placeOrderWithInvoice({
        ...input,
        orderId: "invoice-1",
        operationId: "recipe-order"
      })
      yield* createInvoice("invoice-1").pipe(withWorker)
      yield* Scenarios.deliveryReasons
      yield* qualifyBindings(pg)
      yield* pg.withTransaction(urgentResend)
    })
  )
)
invoke(expandedEnvironment, workerEntry)
invoke(expandedEnvironment, workerEntry)

const jobsTable = jobTables.jobs
const jobOutcome = Effect.fnUntraced(function* (
  operation: string,
  operationId: string,
  slot: string
) {
  const db = yield* Database
  const [job] = yield* db
    .select()
    .from(jobsTable)
    .where(
      and(
        eq(jobsTable.operation, operation),
        eq(jobsTable.operationId, operationId),
        eq(jobsTable.slot, slot)
      )
    )
  assert(job, `${operation}/${operationId}/${slot} exists`)
  return [job.state, job.finalizedAttempts, job.lastFailureCode] as const
})
const drainUntilClaimed = async (
  operation: string,
  operationId: string,
  slot: string
) => {
  const outcome = withApplication(jobOutcome(operation, operationId, slot))
  // A bounded drain may back off without claiming. Only drain again while
  // the fixture is still Pending; never rerun a failed attempt for this check.
  for (let drain = 0; drain < 5; drain++) {
    const observed = await Effect.runPromise(outcome)
    if (observed[0] !== "Pending") {
      return observed
    }
    const result = runCli(expandedEnvironment, workerEntry)
    assert.equal(result.status, 0, `Worker CLI: ${result.stderr}`)
    if (result.stdout || result.stderr) {
      console.log(result.stdout + result.stderr)
    }
  }
  const observed = await Effect.runPromise(outcome)
  assert.notEqual(observed[0], "Pending", `${operationId} was not claimed`)
  return observed
}
await Effect.runPromise(
  withApplication(
    Effect.gen(function* () {
      const db = yield* Database
      const recipients = yield* db
        .select()
        .from(jobsTable)
        .where(eq(jobsTable.name, "orders.send-invoice-to-recipient"))
      assert.deepEqual(
        recipients.map((job) => `${job.operation}/${job.operationId}/${job.slot}`).sort(),
        [
          "invoice.copies/copy-request-1/accountant",
          "invoice.copies/copy-request-1/customer",
          "invoice.initial-delivery/invoice-1/recipient",
          "invoice.resend/resend-request-1/recipient",
          "invoice.resend/resend-request-2/recipient"
        ]
      )
      const [invoice] = yield* db
        .select()
        .from(invoices)
        .where(eq(invoices.invoiceId, "invoice-1"))
      assert(invoice)
      const deliveries = [invoice.deliveryJobId]
      for (const job of recipients) {
        assert.deepEqual(
          [job.version, job.state, job.finalizedAttempts],
          [1, "Completed", 1]
        )
        deliveries.push(job.id)
      }
      for (const deliveryKey of deliveries) {
        assert.deepEqual(
          yield* db
            .select()
            .from(syntheticMail)
            .where(eq(syntheticMail.deliveryKey, deliveryKey)),
          [{ deliveryKey, subject: "Synthetic order invoice", body: invoice.document }]
        )
      }

      const pg = yield* PgClient.PgClient
      // Same SQLSTATE at the body and COMMIT boundaries. Only the body
      // rejection is classified as a known permanent handoff failure.
      yield* pg.unsafe(
        "ALTER TABLE invoices ADD CONSTRAINT handoff_body CHECK (order_id <> 'sql-body')"
      )
      // Unlike table writes, a sequence increment survives the rollback.
      yield* pg.unsafe("CREATE SEQUENCE handoff_commit_calls")
      yield* pg.unsafe(`CREATE FUNCTION reject_handoff_commit() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          PERFORM nextval('handoff_commit_calls');
          RAISE check_violation USING MESSAGE = 'private-commit-fixture';
        END $$`)
      yield* pg.unsafe(`CREATE CONSTRAINT TRIGGER handoff_commit AFTER INSERT ON invoices
        DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.order_id = 'sql-commit')
        EXECUTE FUNCTION reject_handoff_commit()`)
      for (const id of ["sql-body", "sql-commit"]) {
        yield* placeOrderWithInvoice({ ...input, operationId: id, orderId: id })
      }
    })
  )
)
assert.deepEqual(await drainUntilClaimed("order.place", "sql-body", "create-invoice"), [
  "Isolated",
  1,
  "invoice_handoff_rejected"
])
assert.deepEqual(await drainUntilClaimed("order.place", "sql-commit", "create-invoice"), [
  "Active",
  0,
  null
])
invoke(expandedEnvironment, workerEntry)
await Effect.runPromise(
  withApplication(
    Effect.gen(function* () {
      assert.deepEqual(yield* jobOutcome("order.place", "sql-commit", "create-invoice"), [
        "Active",
        0,
        null
      ])
      const pg = yield* PgClient.PgClient
      assert.deepEqual(
        yield* pg.unsafe(
          "SELECT last_value::int AS calls, is_called FROM handoff_commit_calls"
        ),
        [{ calls: 1, is_called: true }],
        "the second drain does not replay the unconfirmed transaction"
      )
      const db = yield* Database
      assert.deepEqual(
        yield* db.select().from(invoices).where(like(invoices.orderId, "sql-%")),
        []
      )
      assert.deepEqual(
        yield* db
          .select()
          .from(jobsTable)
          .where(
            and(
              eq(jobsTable.operation, "invoice.create"),
              like(jobsTable.operationId, "sql-%")
            )
          ),
        []
      )
    })
  )
)

const enqueueReadFailure = (operationId: string) =>
  withApplication(
    Effect.gen(function* () {
      const pg = yield* PgClient.PgClient
      const { ResendInvoice } = yield* ApiDefinitions
      yield* pg.withTransaction(
        ResendInvoice.enqueue({
          operationId,
          slot: "recipient",
          payload: { invoiceId: "invoice-1", recipient: "fixture@example.test" }
        })
      )
    })
  )
const sqlFixture = (...statements: string[]) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const pg = yield* PgClient.PgClient
      for (const statement of statements) {
        yield* pg.unsafe(statement)
      }
    }).pipe(Effect.provide(ClientLayer))
  )
await sqlFixture("ALTER TABLE invoices RENAME TO read_failure_invoices")
await Effect.runPromise(enqueueReadFailure("read-permanent"))
assert.deepEqual(
  await drainUntilClaimed("invoice.resend", "read-permanent", "recipient"),
  ["Isolated", 1, "invoice_read_rejected"]
)
await sqlFixture(
  `CREATE FUNCTION reject_invoice_read() RETURNS text LANGUAGE plpgsql AS $$
    BEGIN RAISE lock_not_available USING MESSAGE = 'private-read-fixture'; END $$`,
  `CREATE VIEW invoices AS
    SELECT invoice_id, order_id, reject_invoice_read() AS document, delivery_job_id
    FROM read_failure_invoices`
)
await Effect.runPromise(enqueueReadFailure("read-transient"))
assert.deepEqual(
  await drainUntilClaimed("invoice.resend", "read-transient", "recipient"),
  ["RetryScheduled", 1, "invoice_read_failed"]
)
await Effect.runPromise(
  withApplication(
    Effect.gen(function* () {
      const pg = yield* PgClient.PgClient
      assert.deepEqual(
        yield* pg.unsafe(`
        SELECT m.delivery_key FROM synthetic_mail m JOIN jobs j ON m.delivery_key = j.id
        WHERE j.operation_id IN ('read-permanent', 'read-transient')
      `),
        []
      )
    })
  )
)
console.log(
  "PASS: shipped worker executes five V1 recipient recipes and the existing V1 delivery; permanent body/read, uncertain COMMIT and transient read keep distinct durable outcomes"
)
