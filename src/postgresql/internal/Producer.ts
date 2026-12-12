import { Cause, Effect, Schema } from "effect"
import {
  EnqueueResult,
  JobIntegrityConflict,
  JobPolicyIncompatible
} from "../../JobContract.js"
import type { PreparedJob } from "../../JobContract.js"
import type { JobId } from "../../JobId.js"
import { JobId as JobIdSchema } from "../../JobId.js"
import type { TransactionQuery } from "../PostgreSqlTransaction.js"
import { JobOperatorRejected, type JobLineage } from "../../JobOperators.js"
import { JobStoreProtocolError } from "../../JobStore.js"
import { dbTime, lineage as readLineage } from "./Rows.js"
import { PostgreSqlFailure } from "../PostgreSqlTransaction.js"
import { maximumMillis, PersistedJobPolicy } from "../../JobPolicy.js"

/** READ COMMITTED is required: the post-conflict statement sees the committed winner. */
export const insertOrCompare = (
  query: TransactionQuery,
  jobs: string,
  payloads: string,
  prepared: PreparedJob,
  operationResponseBudgetMillis: number,
  mixedRoute?: string
) =>
  Effect.gen(function* () {
    const id = yield* Effect.sync(() => globalThis.crypto.randomUUID() as JobId)
    const now = yield* dbTime(query).pipe(
      Effect.catchCause((cause) =>
        Effect.failCause(
          Cause.map(cause, (error) =>
            error instanceof JobStoreProtocolError
              ? new PostgreSqlFailure({ commitKnowledge: "NotCommitted" })
              : error
          )
        )
      )
    )
    return yield* insertOrCompareAt(
      query,
      jobs,
      payloads,
      prepared,
      now,
      operationResponseBudgetMillis,
      id,
      undefined,
      mixedRoute
    ).pipe(
      Effect.catchCause((cause) =>
        Effect.failCause(
          Cause.map(cause, (error) =>
            error instanceof JobOperatorRejected ? new JobIntegrityConflict() : error
          )
        )
      )
    )
  })

/** Reuses an operator-owned DB clock sample; normal enqueue still samples per call. */
export const insertOrCompareAt = (
  query: TransactionQuery,
  jobs: string,
  payloads: string,
  prepared: PreparedJob,
  now: number,
  operationResponseBudgetMillis: number,
  generatedId?: JobId,
  lineage?: JobLineage,
  mixedRoute?: string
) =>
  Effect.gen(function* () {
    const { catalog, producer, encoded } = prepared
    const admissible =
      prepared.policy.leaseDurationMillis - prepared.policy.attemptTimeoutMillis >=
        operationResponseBudgetMillis &&
      prepared.policy.leaseDurationMillis <= maximumMillis - now
    const id =
      generatedId ?? (yield* Effect.sync(() => globalThis.crypto.randomUUID() as JobId))
    const persistedPolicy = yield* Schema.encodeEffect(PersistedJobPolicy)(
      prepared.policy
    ).pipe(Effect.mapError(() => new JobPolicyIncompatible()))
    const rows = yield* query.query(
      `INSERT INTO ${jobs} (id,operation,operation_id,slot,queue,kind,version,policy,initial_available_at,state,available_at,updated_at,original_source_job_id,source_job_id,redrive_kind,created_at${mixedRoute === undefined ? "" : ",mixed_route_key"})
      SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,'Pending',$10,$11,$12,$13,$14,$11${mixedRoute === undefined ? "" : ",$16::jsonb"} WHERE $15::boolean
      ON CONFLICT (operation,operation_id,slot) DO NOTHING RETURNING id`,
      [
        id,
        producer.operation,
        producer.operationId,
        producer.slot,
        catalog.queue,
        catalog.name,
        catalog.version,
        JSON.stringify(persistedPolicy),
        prepared.availableAt ?? null,
        prepared.availableAt ?? now,
        now,
        lineage?.originalSourceJobId ?? null,
        lineage?.sourceJobId ?? null,
        lineage?.kind ?? null,
        admissible,
        ...(mixedRoute === undefined ? [] : [mixedRoute])
      ]
    )
    if (rows.length === 0) {
      // Hold the parent until comparison completes: cleanup cannot remove evidence in between.
      const prior = (yield* query.query(
        `SELECT j.id,j.kind,j.version,j.original_source_job_id,j.source_job_id,j.redrive_kind,p.format_version,p.projection FROM ${jobs} j JOIN ${payloads} p ON p.job_id=j.id
        WHERE j.operation=$1 AND j.operation_id=$2 AND j.slot=$3 FOR KEY SHARE OF j`,
        [producer.operation, producer.operationId, producer.slot]
      ))[0]
      const projection = prior?.projection
      // Admission gates only new rows. A retained matching consequence owns its
      // original policy, regardless of the producer's current defaults or route.
      if (prior === undefined && !admissible) {
        return yield* new JobPolicyIncompatible()
      }
      if (
        prior === undefined ||
        !Schema.is(JobIdSchema)(prior.id) ||
        prior.kind !== catalog.name ||
        prior.version !== catalog.version ||
        prior.format_version !== encoded.formatVersion ||
        !(projection instanceof Uint8Array) ||
        projection.length !== encoded.semanticProjectionBytes.length ||
        !encoded.semanticProjectionBytes.every((byte, i) => byte === projection[i])
      ) {
        // Poison this producer transaction even if trusted application code catches the typed error.
        // A real SQL error forces the outer owner to roll back all domain writes.
        yield* query.query("SELECT 1/0").pipe(Effect.ignore)
        return yield* new JobIntegrityConflict()
      }
      const edge = yield* readLineage(prior).pipe(Effect.orElseSucceed(() => undefined))
      if (
        edge === undefined ||
        (lineage === undefined
          ? edge !== null
          : edge === null ||
            edge.originalSourceJobId !== lineage.originalSourceJobId ||
            edge.kind !== lineage.kind)
      ) {
        yield* query.query("SELECT 1/0").pipe(Effect.ignore)
        return yield* lineage === undefined
          ? new JobIntegrityConflict()
          : new JobOperatorRejected({ reason: "lineage-conflict" })
      }
      return EnqueueResult.AlreadyPresent({ jobId: prior.id as JobId })
    }
    yield* query.query(
      `INSERT INTO ${payloads} (job_id,format_version,payload,projection) VALUES ($1,$2,$3,$4)`,
      [
        id,
        encoded.formatVersion,
        new Uint8Array(encoded.payloadBytes),
        new Uint8Array(encoded.semanticProjectionBytes)
      ]
    )
    return EnqueueResult.Inserted({ jobId: id })
  })
