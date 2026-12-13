import {
  JobRepairCommand,
  JobRepairReceiptRequest,
  JsonValue,
  type JobRepairResult
} from "@effect-jobs/playground-contracts/Repairs"
import type { SandboxView } from "@effect-jobs/playground-contracts/Sandbox"
import { PlaygroundError, JobsRead } from "@effect-jobs/playground-contracts/Services"
import { purchases } from "@effect-jobs/playground-contracts/Storefront"
import { Effect, Match, Schema } from "effect"
import { JobEnqueue } from "effect-jobs/JobEnqueue"
import { JobId } from "effect-jobs/JobId"
import * as Policy from "effect-jobs/JobPolicy"
import { PostgreSqlJobs } from "effect-jobs/PostgreSqlJobs"
import { SqlClient } from "effect/sql/SqlClient"
import * as Tables from "../persistence/authority/Schema.js"
import { SyntheticRepairs } from "../persistence/commands/RepairPersistence.js"
import * as NativeTransaction from "../persistence/NativeTransaction.js"
import { recordedRejection } from "../persistence/read/RecordedRejection.js"
import * as Definitions from "../scenarios/Definitions.js"
import { maxRetainedJobs } from "./Traffic.js"

const requestId = "synthetic-corrected-showcase-v1"

// Ordinary seed batches use the same catalog. Only this producer tuple is
// the reservation for the associated generation (`a` association, `j` job).
export const markerIdentity = `j.operation='${Definitions.showcaseOperation}'
  AND j.operation_id=(a.sandbox_id || ':' || a.generation::text) AND j.slot='encrypted-document'`

// Shared by the publication transaction and public admission. `s` is their
// sandbox row, so proof from another generation cannot qualify this one.
export const readiness = (schema: string) => {
  const t = Tables.relations(schema)

  return `EXISTS(SELECT 1 FROM ${t.associations} a JOIN ${t.jobs} j ON j.id=a.job_id WHERE a.sandbox_id=s.sandbox_id AND a.generation=s.generation AND ${markerIdentity}
      AND j.kind='playground.synthetic-document-export' AND j.queue='playground-private' AND j.version=1 AND j.state='Completed')
    AND EXISTS(SELECT 1 FROM "${schema}"."repair_receipts" r JOIN "${schema}"."job_problems" p ON p.sandbox_id=r.sandbox_id AND p.generation=r.generation AND p.root_job_id=r.receipt->'result'->'problem'->>'rootJobId'
      JOIN ${t.jobs} original ON original.id=r.receipt->'result'->>'sourceJobId'
      WHERE r.sandbox_id=s.sandbox_id AND r.generation=s.generation AND r.operation='Repair' AND r.request_id='${requestId}' AND r.receipt->'result'->>'_tag'='Committed' AND original.state='Dead' AND p.problem->>'state'='Resolved' AND p.problem->'resolution'->>'kind'='SuccessorCompleted'
      AND EXISTS(SELECT 1 FROM "${schema}"."repair_audit" audit WHERE audit.sandbox_id=p.sandbox_id AND audit.generation=p.generation AND audit.root_job_id=p.root_job_id AND audit.fact->>'kind'='SuccessorCompleted'))`
}

const admissionOutcome = Match.type<JobRepairResult>().pipe(
  Match.tag("Committed", () => "committed" as const),
  Match.tag("Rejected", () => "rejected" as const),
  Match.tag("OutcomeUnknown", () => "outcome-unknown" as const),
  Match.exhaustive
)

// Trusted maintenance only. No route accepts this capability or caller-selected flags.
// All state/attempt changes belong to producer + real worker + repair reconciliation.
export const run = (schema: string, sandbox: SandboxView) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient
    const t = Tables.relations(schema)
    const ref = sandbox.ref
    const control = `"${schema}"."demo_control"`

    const inScope = `s.sandbox_id=$1 AND s.generation=$2 AND s.demo_owned
      AND s.expires_at>floor(extract(epoch FROM clock_timestamp())*1000)::bigint
      AND EXISTS(SELECT 1 FROM ${control} d WHERE d.singleton AND s.sandbox_id IN (d.current_id,d.candidate_id))`

    const [scope] = yield* sql.unsafe<{ ready: boolean }>(
      `SELECT (${readiness(schema)}) AS ready FROM ${t.sandboxes} s WHERE ${inScope}`,
      [ref.sandboxId, ref.generation]
    )

    if (!scope) {
      return "waiting" as const
    }

    if (scope.ready) {
      return "ready" as const
    }

    const definitions = yield* Definitions.Definitions
    const producer = definitions.ShowcaseProducer
    const jobs = yield* PostgreSqlJobs
    const repairs = yield* SyntheticRepairs
    const read = yield* JobsRead
    // The unique generation-scoped showcase job doubles as a durable first
    // attempt marker. Only its acknowledged creator can dispatch the repair.
    // An interrupted creator may leave a marker without any admission.
    const operationId = `${ref.sandboxId}:${ref.generation}`

    const marker = sql.unsafe(
      `SELECT id FROM ${t.jobs} WHERE operation=$1 AND operation_id=$2 AND slot='encrypted-document'`,
      [producer.operation, operationId]
    )

    const reserveAttempt = NativeTransaction.withTransaction(
      sql,
      Effect.gen(function* () {
        const owned = yield* sql.unsafe(
          `SELECT s.sandbox_id FROM ${t.sandboxes} s WHERE ${inScope} FOR UPDATE OF s`,
          [ref.sandboxId, ref.generation]
        )

        if (owned.length !== 1) {
          return "waiting" as const
        }

        const existing = yield* marker

        if (existing.length) {
          return "lookup" as const
        }

        const reserved = yield* sql.unsafe(
          `UPDATE ${t.sandboxes} SET retained_jobs=retained_jobs+1 WHERE sandbox_id=$1 AND retained_jobs<$2 RETURNING sandbox_id`,
          [ref.sandboxId, maxRetainedJobs]
        )

        if (reserved.length !== 1) {
          return yield* new PlaygroundError({ code: "limit-reached" })
        }

        const { identity } = purchases[0]

        const payload: Definitions.SyntheticExportPayload = {
          sandbox: ref,
          version: 1,
          seed: 123,
          sequence: 1,
          behavior: "success",
          ...identity,
          document: {
            subject: identity.actor,
            tenant: identity.tenant,
            note: `Issue a duplicate invoice for ${identity.order}. Keep the original billing address.`
          }
        }

        const result = yield* producer
          .enqueue({
            slot: "encrypted-document",
            operationId,
            policy: Policy.defaultPolicy,
            payload
          })
          .pipe(Effect.provideService(JobEnqueue, jobs.producer))

        if (result._tag !== "Inserted") {
          return yield* new PlaygroundError({ code: "unavailable" })
        }

        yield* sql.unsafe(
          `INSERT INTO ${t.associations}(sandbox_id,generation,job_id,relations) VALUES($1,$2,$3,$4::jsonb)`,
          [
            ref.sandboxId,
            ref.generation,
            result.jobId,
            JSON.stringify({
              syntheticActor: payload.actor,
              syntheticTenant: payload.tenant,
              syntheticOrderId: payload.order
            })
          ]
        )

        return "dispatch" as const
      })
    )

    const request = yield* Schema.decodeUnknownEffect(JobRepairReceiptRequest)({
      sandbox: ref,
      requestId
    })

    const lookup = repairs.receipt({ sandbox }, request).pipe(Effect.map(admissionOutcome))

    const admitted = yield* sql.unsafe(
      `SELECT request_id FROM "${schema}"."repair_admission" WHERE sandbox_id=$1 AND generation=$2 AND operation='Repair' AND request_id=$3`,
      [ref.sandboxId, ref.generation, request.requestId]
    )

    if (admitted.length || (yield* marker).length) {
      return yield* lookup
    }

    const rows = yield* sql.unsafe<{ id: string }>(
      `SELECT j.id FROM ${t.jobs} j JOIN ${t.associations} a ON a.job_id=j.id JOIN ${t.ledger} l ON l.job_id=j.id AND l.sandbox_id=a.sandbox_id AND l.generation=a.generation WHERE a.sandbox_id=$1 AND a.generation=$2 AND j.kind='playground.welcome-email' AND ${recordedRejection} AND NOT EXISTS(SELECT 1 FROM "${schema}"."job_repair_members" m WHERE m.sandbox_id=a.sandbox_id AND m.generation=a.generation AND m.job_id=j.id) ORDER BY j.id COLLATE "C" LIMIT 1`,
      [ref.sandboxId, ref.generation]
    )

    if (!rows[0]) {
      return "waiting" as const
    }

    const detail = yield* read.detail(
      { sandbox },
      { sandbox: ref, jobId: yield* Schema.decodeUnknownEffect(JobId)(rows[0].id) }
    )

    if (detail.payload._tag !== "Available" || detail.payload.encryption !== "None") {
      return "waiting" as const
    }

    const old = yield* Schema.decodeUnknownEffect(Definitions.Payload)(detail.payload.encoded, {
      onExcessProperty: "error"
    })

    const command = yield* Schema.decodeUnknownEffect(JobRepairCommand)(
      {
        ...request,
        jobId: detail.job.jobId,
        expectedState: "Dead",
        expectedLifecycleVersion: detail.job.lifecycleVersion,
        expectedResolutionVersion: detail.problem?.version ?? 0,
        action: "corrected-redrive",
        payload: yield* Schema.decodeUnknownEffect(JsonValue)({
          ...old,
          behavior: "success"
        }),
        reason: "Verified the recipient address and resubmitted the welcome email.",
        confirmDuplicateEffects: true,
        investigation: { _tag: "KnownFailure" }
      },
      { onExcessProperty: "error" }
    )

    const attempt = yield* reserveAttempt

    if (attempt === "waiting") {
      return "waiting" as const
    }

    return yield* attempt === "lookup"
      ? lookup
      : repairs.execute({ sandbox }, command).pipe(Effect.map(admissionOutcome))
  })
