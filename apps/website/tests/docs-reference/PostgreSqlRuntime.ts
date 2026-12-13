import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { join } from "node:path"
import * as PgClient from "@effect/sql-pg/PgClient"
import { Effect, Exit, Cause, Option, Redacted, Schema } from "effect"
import { JobEnqueue } from "effect-jobs/JobEnqueue"
import { JobOperators, type JobRedriveRequest, type JobRedriveResult } from "effect-jobs/JobOperators"
import { PostgreSqlJobs } from "effect-jobs/PostgreSqlJobs"
import {
  ReportsLayer,
  ReportOwnershipRejected,
  checkReportsStorage,
  readReceipt,
  requestReport
} from "../../examples/docs/DrizzleReportRequest.js"
import { migrationSql } from "../../examples/docs/Migrations.js"
import { recordGeneratedReport, drainReports } from "../../examples/docs/PostgreSqlReports.js"
import * as Repeats from "../../examples/docs/Repeats.js"
import { correctedRedriveReport, redriveReport } from "../../examples/docs/ReportOperators.js"
import {
  ReportDefinitions,
  ReportPolicy,
  enqueueReport,
  enqueueStandaloneReport,
  renderReport
} from "../../examples/docs/ReportWorkflow.js"
import * as StockFlow from "../../examples/docs/StockFlow.js"
// Native SQL APIs are intentionally pinned to Effect 4.1.3 by this qualification.
// @effect-diagnostics unstableApiUsage:off

// Only the disposable loopback container created by Qualify.ts is connected here.
const port = Number(process.env.DOCS_TEST_PG_PORT)
const password = process.env.PGPASSWORD
assert(password)
assert(Number.isInteger(port) && port > 0)

const ClientLayer = PgClient.layer({
  host: "127.0.0.1",
  port,
  username: "postgres",
  password: Redacted.make(password),
  database: "postgres",
  connectTimeout: "2 seconds",
  idleTimeout: "2 seconds"
})

const payload = { reportId: "report-1", rows: [{ product: "widget", units: 3 }] }
const directory = await mkdtemp(join(import.meta.dirname, "pg-reports-"))

try {
  await Effect.runPromise(
    Effect.gen(function* () {
      const client = yield* PgClient.PgClient

      // Apply the migrations before explicitly checking readiness.
      for (const statement of migrationSql.split(";").filter((part) => part.trim())) {
        yield* client.unsafe(statement)
      }

      yield* Effect.gen(function* () {
        const { RequestReport, GenerateReport } = yield* ReportDefinitions
        const jobs = yield* PostgreSqlJobs
        yield* jobs.ready

        const missing = yield* enqueueReport("missing", payload).pipe(
          Effect.provideService(JobEnqueue, jobs.producer),
          Effect.exit
        )

        assert(Exit.isFailure(missing), "ambient enqueue must reject missing transaction")

        assert.equal(
          Schema.decodeUnknownSync(Schema.Struct({ _tag: Schema.String }))(Cause.squash(missing.cause))._tag,
          "JobPersistenceError"
        )

        assert.equal(
          Schema.decodeUnknownSync(Schema.Struct({ reason: Schema.String }))(Cause.squash(missing.cause))
            .reason,
          "transaction-required"
        )

        yield* checkReportsStorage
        const first = yield* requestReport("op-1", payload)
        const duplicate = yield* requestReport("op-1", payload)
        assert.equal(first._tag, "Inserted")
        assert.equal(duplicate._tag, "AlreadyPresent")
        assert.equal(first.jobId, duplicate.jobId)

        const changed = yield* requestReport("op-1", {
          ...payload,
          rows: [{ product: "changed", units: 3 }]
        }).pipe(Effect.exit)

        assert(Exit.isFailure(changed), "changed content must conflict")

        assert.equal(
          Schema.decodeUnknownSync(Schema.Struct({ _tag: Schema.String }))(Cause.squash(changed.cause))._tag,
          "JobIntegrityConflict"
        )

        const rolledBack = yield* client
          .withTransaction(
            Effect.gen(function* () {
              yield* client`INSERT INTO report_requests VALUES ('rollback-op', 'rollback-report')`

              yield* enqueueReport("rollback-op", {
                ...payload,
                reportId: "rollback-report"
              }).pipe(Effect.provideService(JobEnqueue, jobs.producer))

              return yield* Effect.fail("application-rollback")
            })
          )
          .pipe(Effect.exit)

        assert(Exit.isFailure(rolledBack))

        assert.equal(
          (yield* client`SELECT * FROM report_requests WHERE operation_id = 'rollback-op'`).length,
          0
        )

        assert.equal((yield* client`SELECT * FROM jobs WHERE operation_id = 'rollback-op'`).length, 0)

        const activeStandalone = yield* client
          .withTransaction(enqueueStandaloneReport("standalone-active", payload))
          .pipe(Effect.exit)

        assert(Exit.isFailure(activeStandalone), "standalone must reject the active same-client transaction")

        assert.equal(
          Schema.decodeUnknownSync(Schema.Struct({ reason: Schema.String }))(
            Cause.squash(activeStandalone.cause)
          ).reason,
          "active-transaction"
        )

        const drain = yield* drainReports(directory)
        const nextDrain = yield* drainReports(directory)
        assert.equal(drain.claimed + nextDrain.claimed, 2)
        assert.equal((yield* client`SELECT state FROM jobs WHERE id = ${first.jobId}`)[0]!.state, "Completed")
        assert.equal((yield* client`SELECT * FROM jobs`).length, 2)
        yield* recordGeneratedReport(first.jobId, payload)
        assert.equal((yield* client`SELECT * FROM jobs`).length, 2)
        assert.equal((yield* client`SELECT * FROM generated_reports`).length, 1)

        const conflictingHandoff = yield* recordGeneratedReport(first.jobId, {
          ...payload,
          rows: [{ product: "changed", units: 1 }]
        }).pipe(Effect.exit)

        assert(Exit.isFailure(conflictingHandoff))

        assert.equal(
          Schema.decodeUnknownSync(Schema.Struct({ _tag: Schema.String }))(
            Cause.squash(conflictingHandoff.cause)
          )._tag,
          "Isolate"
        )

        assert.equal((yield* client`SELECT * FROM generated_reports`).length, 1)

        const invalid = yield* requestReport("bad", {
          ...payload,
          reportId: "../escape"
        }).pipe(Effect.exit)

        assert(Exit.isFailure(invalid))

        assert.equal(
          Schema.decodeUnknownSync(Schema.Struct({ _tag: Schema.String }))(Cause.squash(invalid.cause))._tag,
          "ReportRequestRejected"
        )

        const standalonePayload = {
          ...payload,
          rows: [{ product: "standalone", units: 7 }]
        }

        const standalone = yield* enqueueStandaloneReport("op-1", standalonePayload)
        const duplicateStandalone = yield* enqueueStandaloneReport("op-1", standalonePayload)
        assert.equal(standalone._tag, "Inserted")
        assert.equal(duplicateStandalone._tag, "AlreadyPresent")
        assert.equal(duplicateStandalone.jobId, standalone.jobId)
        assert.notEqual(standalone.jobId, first.jobId)

        const unowned = yield* RequestReport.enqueueStandalone({
          operationId: "unowned",
          slot: "generate",
          payload: standalonePayload,
          policy: yield* ReportPolicy
        })

        assert.equal((yield* drainReports(directory)).claimed, 2)
        assert.deepEqual(yield* readReceipt("op-1"), [{ jobId: first.jobId }])
        assert.equal((yield* client`SELECT * FROM report_request_receipts`).length, 1)
        assert.equal((yield* client`SELECT * FROM generated_reports`).length, 1)
        assert.equal((yield* client`SELECT * FROM jobs WHERE operation = 'report.generated'`).length, 1)

        assert.equal(
          (yield* client`SELECT state FROM jobs WHERE id = ${standalone.jobId}`)[0]!.state,
          "Completed"
        )

        assert.deepEqual(
          yield* client`SELECT state, last_failure_code FROM jobs WHERE id = ${unowned.jobId}`,
          [{ state: "Isolated", last_failure_code: "report_handoff_conflict" }]
        )

        assert.equal(
          yield* Effect.promise(() =>
            readFile(join(directory, "standalone", `${standalone.jobId}.csv`), "utf8")
          ),
          renderReport(standalonePayload)
        )

        assert.equal(
          yield* Effect.promise(() => readFile(join(directory, "report-1.csv"), "utf8")),
          renderReport(payload)
        )

        // Fixture-only terminal sources model an investigated failure. The
        // ordinary redrive creates the first edge, then its artifact is damaged.
        yield* client`CREATE TABLE report_test_command_receipts (command_id text PRIMARY KEY, job_id text NOT NULL REFERENCES jobs(id))`
        yield* client`UPDATE jobs SET state = 'Isolated', completed_at = NULL, cleanup_at = NULL WHERE id = ${first.jobId}`

        const command = (
          operationId: string,
          jobId: typeof first.jobId,
          lifecycleVersion: number
        ): JobRedriveRequest => ({
          expected: { jobId, state: "Isolated", lifecycleVersion },
          producer: { operation: "report.operator", operationId, slot: "generate" }
        })

        // Use the fixture's actual lifecycle version, including worker finalization.
        const source = (yield* client`SELECT lifecycle_version FROM jobs WHERE id = ${first.jobId}`)[0]!

        const initial = (operationId: string) =>
          command(operationId, first.jobId, Number(source.lifecycle_version))

        const authority = (operationId: string, confirmed = true) => ({
          authorizeAndAdmit: Effect.void,
          confirmDuplicateEffects: () => Effect.succeed(confirmed),
          saveReceipt: (result: JobRedriveResult) =>
            client`INSERT INTO report_test_command_receipts VALUES (${operationId}, ${result.jobId})`.pipe(
              Effect.asVoid,
              Effect.orDie
            )
        })

        const foreign = { ...payload, reportId: "other-report" }
        yield* requestReport("other-request", foreign)
        const foreignDrain = yield* drainReports(directory)
        const foreignDelivery = yield* drainReports(directory)
        assert.equal(foreignDrain.claimed + foreignDelivery.claimed, 2)

        for (const [operationId, replacement] of [
          ["changed-report", standalonePayload],
          ["foreign-report", foreign]
        ] as const) {
          const error = yield* correctedRedriveReport(
            authority(operationId),
            initial(operationId),
            replacement
          ).pipe(Effect.flip)

          assert(error instanceof ReportOwnershipRejected)
        }

        const denied = yield* correctedRedriveReport(
          authority("denied", false),
          initial("denied"),
          payload
        ).pipe(Effect.flip)

        assert.equal(denied.message, "Redrive requires duplicate-effects confirmation")
        assert.deepEqual(yield* client`SELECT * FROM report_test_command_receipts`, [])
        assert.deepEqual(yield* client`SELECT id FROM jobs WHERE operation = 'report.operator'`, [])

        // Defense in depth: a generic operator bypassing the application check
        // cannot overwrite the request-owned file or produce its delivery.
        const operators = yield* JobOperators

        const unsafe = yield* jobs.withTransaction(() =>
          operators.correctedRedrive(GenerateReport, {
            ...initial("unchecked"),
            payload: standalonePayload
          })
        )

        assert.equal((yield* drainReports(directory)).claimed, 1)

        assert.deepEqual(yield* client`SELECT state FROM jobs WHERE id = ${unsafe.jobId}`, [
          { state: "Isolated" }
        ])

        assert.deepEqual(
          yield* client`SELECT id FROM jobs WHERE operation = 'report.generated' AND operation_id = ${unsafe.jobId}`,
          []
        )

        assert.equal(
          yield* Effect.promise(() => readFile(join(directory, "report-1.csv"), "utf8")),
          renderReport(payload)
        )

        const plain = yield* redriveReport(authority("plain"), initial("plain"))
        yield* client`UPDATE jobs SET state = 'Isolated' WHERE id = ${plain.jobId}`
        yield* client`UPDATE job_payloads SET payload = convert_to('{}', 'UTF8') WHERE job_id = ${plain.jobId}`

        const corrected = yield* correctedRedriveReport(
          authority("corrected"),
          command("corrected", plain.jobId, 0),
          payload
        )

        assert.equal(corrected.lineage.originalSourceJobId, plain.jobId)
        assert.equal(corrected.lineage.kind, "CorrectedRedrive")

        assert.deepEqual(
          yield* client`SELECT job_id FROM report_test_command_receipts WHERE command_id = 'corrected'`,
          [{ job_id: corrected.jobId }]
        )

        const correctedDrain = yield* drainReports(directory)
        const deliveryDrain = yield* drainReports(directory)
        assert.equal(correctedDrain.claimed + deliveryDrain.claimed, 2)

        assert.deepEqual(yield* client`SELECT state FROM jobs WHERE id = ${corrected.jobId}`, [
          { state: "Completed" }
        ])

        assert.deepEqual(
          yield* client`SELECT generated_by FROM generated_reports WHERE report_id = ${payload.reportId}`,
          [{ generated_by: first.jobId }]
        )

        assert.deepEqual(
          yield* client`SELECT state FROM jobs WHERE operation = 'report.generated' AND operation_id = ${corrected.jobId}`,
          [{ state: "Completed" }]
        )
      }).pipe(Effect.provide(ReportsLayer))

      for (const statement of Repeats.repeatSql.split(";").filter((part) => part.trim())) {
        yield* client.unsafe(statement)
      }

      const scheduler = yield* Repeats.makeScheduler
      yield* Repeats.register(scheduler)
      const next = yield* scheduler.inspect("stock.west")
      yield* Repeats.register(scheduler)
      assert.deepEqual(yield* scheduler.inspect("stock.west"), next)
      assert.equal((yield* Repeats.stopEast(scheduler))?.state, "Cancelled")
      const restarted = yield* Repeats.makeScheduler
      const outcomes = yield* Repeats.sweep(restarted)
      assert.equal(outcomes.find((item) => item.key === "stock.west")?._tag, "Enqueued")
      assert.equal((yield* restarted.inspect("stock.east"))?.state, "Cancelled")
      assert.equal((yield* restarted.inspect("stock.west"))?.state, "Active")

      assert.deepEqual(
        yield* client`SELECT state FROM jobs WHERE operation = 'stock.check' AND operation_id LIKE 'repeat:stock.west:1:%'`,
        [{ state: "Pending" }]
      )

      // Submit one statement through the extended query protocol; never split
      // the flow migration's nested DO block at its internal semicolons.
      yield* client.unsafe(`DO $stock$ BEGIN ${StockFlow.migrationSql} END $stock$`)
      const sample = yield* StockFlow.run
      assert.equal(sample.root._tag, "Inserted")
      const waiting = Option.getOrThrow(sample.waiting)
      assert.equal(waiting.phase, "WaitingChildren")
      assert.equal(waiting.settled, 0)

      assert.deepEqual(
        waiting.children.map((child) => child.key),
        ["west", "east"]
      )

      const ready = Option.getOrThrow(sample.ready)
      assert.equal(ready.phase, "Collect")
      assert.equal(ready.settled, 2)
      assert.equal(ready.state, "Pending")
      assert.equal(Option.getOrThrow(sample.final).state, "Completed")
      const newWorker = yield* StockFlow.make

      assert.deepEqual(yield* newWorker.request("stock-041"), {
        _tag: "AlreadyPresent",
        jobId: sample.root.jobId
      })

      assert.deepEqual(yield* client`SELECT root_id, units FROM stock_flow.totals`, [
        { root_id: sample.root.jobId, units: 12 }
      ])
    }).pipe(Effect.provide(ClientLayer))
  )

  assert.equal(await readFile(join(directory, "report-1.csv"), "utf8"), renderReport(payload))
  assert.equal(await readFile(join(directory, "delivered/report-1.csv"), "utf8"), renderReport(payload))
  const runtime = process.versions.bun ? "bun" : "node"

  const cli = (mode: string, operationId: string) =>
    spawnSync(runtime, ["compiled/RunReports.js"], {
      cwd: import.meta.dirname,
      timeout: 20_000,
      encoding: "utf8",
      env: {
        ...process.env,
        DATABASE_URL: `postgres://postgres:${encodeURIComponent(password)}@127.0.0.1:${port}/postgres`,
        REPORT_MODE: mode,
        REPORT_DIRECTORY: directory,
        OPERATION_ID: operationId,
        REPORT_ID: "entrypoint-report-sentinel"
      }
    })

  for (const mode of ["request", "drain", "drain"]) {
    const result = cli(mode, "entrypoint-2")
    assert.ifError(result.error)
    assert.equal(result.status, 0, `complete entrypoint ${mode}: ${result.stderr}`)
  }

  const duplicateKey = cli("request", "private-operation-sentinel")
  assert.ifError(duplicateKey.error)
  assert.equal(duplicateKey.status, 1)
  assert.equal(duplicateKey.stderr.trim(), "Reports command failed.")
  assert.equal(duplicateKey.stdout, "", "CLI must not print provider diagnostics")

  assert.equal(
    await readFile(join(directory, "entrypoint-report-sentinel.csv"), "utf8"),
    renderReport({
      reportId: "entrypoint-report-sentinel",
      rows: [{ product: "widget", units: 3 }]
    })
  )
} finally {
  await rm(directory, { recursive: true, force: true })
}

console.log(
  "real PG transactions, standalone isolation, report ownership, corrected redrive, handoff and CLI redaction PASS"
)
