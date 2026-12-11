// Native SQL APIs are intentionally pinned to Effect 4.1.3 by this checked example.
// @effect-diagnostics unstableApiUsage:off
import { Duration, Context, Effect, Layer, Schema } from "effect"
import * as PgClient from "@effect/sql-pg/PgClient"
import * as Drizzle from "drizzle-orm/effect-postgres"
import { eq } from "drizzle-orm"
import { pgTable, text } from "drizzle-orm/pg-core"
import * as PostgreSqlJobs from "effect-jobs/PostgreSqlJobs"
import * as PostgreSqlNative from "effect-jobs/PostgreSqlNative"
import * as PostgreSqlDrizzleSchema from "effect-jobs/PostgreSqlDrizzleSchema"
import * as JobPayloadCodec from "effect-jobs/JobPayloadCodec"
import { jobPayloadFormatVersion } from "effect-jobs/JobContract"
import type { JobId } from "effect-jobs/JobId"
import { OperationId } from "effect-jobs/JobIdentity"
import { enqueueReport, ReportPayload, ReportDefinitionsLayer } from "./ReportWorkflow.js"

// #region schema
const jobTables = PostgreSqlDrizzleSchema.makeJobTables({})
export const reportRequests = pgTable("report_requests", {
  operationId: text("operation_id").primaryKey(),
  reportId: text("report_id").notNull().unique()
})
export const reportRequestReceipts = pgTable("report_request_receipts", {
  operationId: text("operation_id")
    .primaryKey()
    .references(() => reportRequests.operationId),
  jobId: text("job_id")
    .notNull()
    .references(() => jobTables.jobs.id)
})
export const generatedReports = pgTable("generated_reports", {
  reportId: text("report_id")
    .primaryKey()
    .references(() => reportRequests.reportId),
  generatedBy: text("generated_by")
    .notNull()
    .unique()
    .references(() => jobTables.jobs.id)
})
// #endregion schema

export class Database extends Context.Service<
  Database,
  Effect.Success<ReturnType<typeof Drizzle.makeWithDefaults>>
>()("docs/Database") {}

// #region setup
// Build once for the application lifetime, with ONE host-owned PgClient Layer.
const DatabaseLayer = Layer.effect(Database, Drizzle.makeWithDefaults())
const ReportJobsLayer = Layer.unwrap(
  Effect.map(PgClient.PgClient, (client) =>
    PostgreSqlJobs.layerNoDeps({
      ...jobTables.mapping,
      operationResponseBudget: Duration.millis(100)
    }).pipe(
      Layer.provide(
        PostgreSqlNative.layer({ client, operationTimeout: Duration.seconds(2) })
      )
    )
  )
)
export const ReportsLayer = Layer.mergeAll(
  DatabaseLayer,
  ReportJobsLayer,
  ReportDefinitionsLayer
)
// ProvideMerge the same scoped PgClient Layer to ReportsLayer at composition;
// keep its PgClient output for requestReport. Close the app Scope at shutdown.
// #endregion setup

// #region readiness
export const checkReportsStorage = Effect.gen(function* () {
  const jobs = yield* PostgreSqlJobs.PostgreSqlJobs
  yield* jobs.ready
})
// #endregion readiness

export class ReportRequestRejected extends Schema.TaggedError<ReportRequestRejected>()(
  "ReportRequestRejected",
  {}
) {}

// #region request
// Application authority/admission must precede this call.
export const requestReport = (operationId: string, payload: ReportPayload) =>
  Effect.gen(function* () {
    const decoded = yield* Schema.decodeUnknownEffect(ReportPayload)(payload).pipe(
      Effect.mapError(() => new ReportRequestRejected())
    )
    const identity = yield* Schema.decodeUnknownEffect(OperationId)(operationId).pipe(
      Effect.mapError(() => new ReportRequestRejected())
    )

    const db = yield* Database
    const pg = yield* PgClient.PgClient

    return yield* pg.withTransaction(
      Effect.gen(function* () {
        yield* db
          .insert(reportRequests)
          .values({ operationId: identity, reportId: decoded.reportId })
          .onConflictDoNothing({ target: reportRequests.operationId })

        const result = yield* enqueueReport(identity, decoded)

        yield* db
          .insert(reportRequestReceipts)
          .values({ operationId: identity, jobId: result.jobId })
          .onConflictDoNothing({ target: reportRequestReceipts.operationId })

        return result
      })
    )
  })
// #endregion request

// #region reconcile
// Read outside the uncertain transaction, on the application's primary database.
export const readReceipt = (operationId: string) =>
  Effect.gen(function* () {
    const db = yield* Database
    return yield* db
      .select({ jobId: reportRequestReceipts.jobId })
      .from(reportRequestReceipts)
      .where(eq(reportRequestReceipts.operationId, operationId))
      .limit(1)
  })
// An absent receipt does not establish NotCommitted or authorize replay.
// #endregion reconcile

export class ReportOwnershipRejected extends Schema.TaggedError<ReportOwnershipRejected>()(
  "ReportOwnershipRejected",
  {}
) {}

const decodeRequestArtifact = Schema.decodeUnknownEffect(
  Schema.Struct({
    formatVersion: Schema.Literal(jobPayloadFormatVersion),
    payloadBytes: Schema.Uint8Array,
    semanticProjectionBytes: Schema.Uint8Array
  })
)
const sameReport = Schema.toEquivalence(ReportPayload)

// The request receipt anchors the reservation to its original immutable job.
// Retain the receipt, original artifact and any intervening lineage while a
// successor may run. Missing or invalid evidence cannot authorize a file write.
export const verifyReportOwnership = (jobId: JobId, payload: ReportPayload) =>
  Effect.gen(function* () {
    const pg = yield* PgClient.PgClient
    const rows = yield* pg`
      WITH RECURSIVE lineage(id, source_job_id) AS (
        SELECT id, source_job_id FROM jobs WHERE id = ${jobId}
        UNION
        SELECT source.id, source.source_job_id
        FROM lineage JOIN jobs source ON source.id = lineage.source_job_id
      )
      SELECT artifact.format_version AS "formatVersion",
             artifact.payload AS "payloadBytes",
             artifact.projection AS "semanticProjectionBytes"
      FROM report_requests request
      JOIN report_request_receipts receipt USING (operation_id)
      JOIN lineage ON lineage.id = receipt.job_id
      JOIN job_payloads artifact ON artifact.job_id = receipt.job_id
      WHERE request.report_id = ${payload.reportId}
    `
    const artifact = yield* decodeRequestArtifact(rows[0]).pipe(
      Effect.mapError(() => new ReportOwnershipRejected())
    )
    const original = yield* JobPayloadCodec.decodeJobPayload(
      ReportPayload,
      artifact
    ).pipe(Effect.mapError(() => new ReportOwnershipRejected()))
    if (!sameReport(original, payload)) {
      return yield* new ReportOwnershipRejected()
    }
  })

// Apply with the host migration tool before ReportsLayer; imports execute no DDL.
export { migrationSql } from "./Migrations.js"
