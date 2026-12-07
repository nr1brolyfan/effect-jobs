import { confirmedTransition, observe } from "../../JobTelemetry.js"
import { Cause, Effect, Result, Schema, SchemaGetter } from "effect"
import * as Lifecycle from "../../JobLifecycle.js"
import * as Store from "../../JobStore.js"
import { QueueName, type JobAddress } from "../../JobIdentity.js"
import { JobPolicyIncompatible } from "../../JobContract.js"
import type { EncodedJobPayload } from "../../JobContract.js"
import { maximumMillis } from "../../JobPolicy.js"
import * as Reconciliation from "../../internal/lifecycle/Reconciliation.js"
import {
  encodeFinalizationReceipt,
  FinalizationRequest
} from "../../internal/lifecycle/FinalizationReceipt.js"
import { childOperation } from "../../internal/flow/Plan.js"
import { ResultArtifact } from "../../internal/flow/Results.js"
import { JobId } from "../../JobId.js"
import { PostgreSqlFailure } from "../PostgreSqlTransaction.js"
import type {
  ApplicationAdapter,
  PostgreSqlError,
  TransactionQuery
} from "../PostgreSqlTransaction.js"
import { claimArtifact, dbTime, fromResult, snapshot, writeSnapshot } from "./Rows.js"

import type { makeHistoryWriter } from "./AttemptHistory.js"
import type { make as makeFlow } from "./Flow.js"
import type { FlowRelations } from "./FlowSchema.js"

const inputError = () => new Store.JobStoreProtocolError({ reason: "invalid-input" })
const decode = <S extends Schema.Top>(schema: S, value: unknown) =>
  Schema.decodeUnknownEffect(schema, { onExcessProperty: "error" })(value).pipe(
    Effect.mapError(inputError)
  )
// Reconciliation owns the existing timestamp bounds and diagnostic ordering.
const ObservationRow = Schema.Struct({ db_now: Schema.Unknown }).pipe(
  Schema.decodeTo(Schema.Struct({ dbNow: Schema.Number }), {
    decode: SchemaGetter.transform((row) => ({ dbNow: Number(row.db_now) })),
    encode: SchemaGetter.forbiddenEncoding
  })
)
const finalizationInput = (input: Store.FinalizationRequest) =>
  decode(FinalizationRequest, input).pipe(
    Effect.map((decoded): Store.FinalizationRequest => ({
      ownership: { ...decoded.ownership },
      finalization: { ...decoded.finalization },
      before: {
        ...decoded.before,
        policy: {
          ...decoded.before.policy,
          retrySchedule: { ...decoded.before.policy.retrySchedule },
          completedRetention: { ...decoded.before.policy.completedRetention },
          deadRetention: { ...decoded.before.policy.deadRetention }
        }
      }
    }))
  )
const snapshotResult = (encoded: EncodedJobPayload) =>
  decode(ResultArtifact, encoded).pipe(
    Effect.map((value) => ({
      formatVersion: value.formatVersion,
      payloadBytes: new Uint8Array(value.payloadBytes),
      semanticProjectionBytes: new Uint8Array(value.semanticProjectionBytes)
    }))
  )
export const unknownResult = <A, B, E, R>(
  effect: Effect.Effect<A, E, R>,
  unknown: () => B
) =>
  effect.pipe(
    Effect.catchCause((cause) => {
      const reason = cause.reasons[0]
      // An uncertain result does not replace additional failures, defects or interruption.
      if (
        cause.reasons.length === 1 &&
        reason !== undefined &&
        Cause.isFailReason(reason) &&
        reason.error instanceof PostgreSqlFailure &&
        reason.error.commitKnowledge === "Unknown"
      ) {
        return Effect.succeed(unknown())
      }
      return Effect.failCause(cause)
    })
  )

/** Invalid durable metadata is removed from scheduling, not repaired into executable data. */
const isolate = (query: TransactionQuery, jobs: string, id: unknown, now: number) =>
  query.query(
    `UPDATE ${jobs} SET state='Isolated',lease_token=NULL,lease_expires_at=NULL,completed_at=NULL,
  updated_at=$2,last_failure_code='invalid_artifact',
  lifecycle_version=CASE WHEN lifecycle_version BETWEEN 0 AND 9007199254740990 THEN lifecycle_version+1 ELSE lifecycle_version END WHERE id=$1`,
    [id, now]
  )

export const makeStore = (
  adapter: ApplicationAdapter,
  jobs: string,
  payloads: string,
  budget: number,
  writeHistory?: ReturnType<typeof makeHistoryWriter>,
  flow?: ReturnType<typeof makeFlow>,
  parent?: JobAddress
) => {
  const select = `SELECT j.*,p.format_version,p.payload,p.projection FROM ${jobs} j LEFT JOIN ${payloads} p ON p.job_id=j.id`
  const locked = (query: TransactionQuery, id: string) =>
    query.query(`${select} WHERE j.id=$1 FOR UPDATE OF j`, [id])
  const invalidArtifact = () =>
    new Store.JobStoreProtocolError({ reason: "invalid-artifact" })
  const quarantineClaim = Effect.fnUntraced(function* (
    query: TransactionQuery,
    row: Record<string, unknown>,
    now: number
  ) {
    if (flow !== undefined) {
      // This transaction already holds the child lock. Fail closed instead of
      // quarantining without a parent lock or acquiring locks in reverse order.
      const id = yield* decode(JobId, row.id)
      if (
        row.operation === childOperation ||
        (yield* flow.memberOf(query, id)) !== undefined
      ) {
        return yield* invalidArtifact()
      }
    }
    yield* isolate(query, jobs, row.id, now)
  })
  const claim: Store.JobStoreService<PostgreSqlError>["claim"] = (input) =>
    Effect.gen(function* () {
      const validated = Store.validateClaimRequest(input)
      if (Result.isFailure(validated)) {
        return yield* validated.failure
      }
      const request = {
        ...validated.success,
        supportedCatalog: validated.success.supportedCatalog.map((catalog) => ({
          queue: catalog.queue,
          name: catalog.name,
          version: catalog.version
        }))
      }
      const result = yield* unknownResult(
        adapter.ownedTransaction((query) =>
          Effect.gen(function* () {
            const now = yield* dbTime(query)
            const params: Array<unknown> = [request.queue, now]
            const supported = request.supportedCatalog
              .map((entry) => {
                params.push(entry.name, entry.version)
                return `(j.kind=$${params.length - 1} AND j.version=$${params.length})`
              })
              .join(" OR ")
            const scope =
              parent === undefined
                ? ""
                : (flow?.claimScope(parent, params) ?? "AND false")
            const row = (yield* query.query(
              `${select} WHERE j.queue=$1 AND (${supported})
        AND j.state IN ('Pending','RetryScheduled') AND j.available_at <= $2 ${scope}
        ORDER BY j.available_at,j.id LIMIT 1 FOR UPDATE OF j SKIP LOCKED`,
              params
            ))[0]
            if (row === undefined) {
              return Store.ClaimResult.Empty()
            }
            const before = snapshot(row)
            if (Result.isFailure(before)) {
              yield* quarantineClaim(query, row, now)
              return Store.ClaimResult.Empty()
            }
            // A valid retained policy incompatible with this deployment is not
            // corrupt data. Leave its state, ownership and artifact untouched.
            const { leaseDurationMillis, attemptTimeoutMillis } = before.success.policy
            const reserveMillis = leaseDurationMillis - attemptTimeoutMillis
            if (reserveMillis < budget) {
              return yield* new JobPolicyIncompatible({
                reserveMillis,
                requiredMillis: budget
              })
            }
            if (leaseDurationMillis > maximumMillis - now) {
              return yield* new JobPolicyIncompatible()
            }
            const plan = Lifecycle.claim(before.success, request.leaseToken, now, budget)
            if (Result.isFailure(plan)) {
              // Other invalid transition plans are quarantined, never dispatched.
              yield* quarantineClaim(query, row, now)
              return Store.ClaimResult.Empty()
            }
            yield* writeSnapshot(query, jobs, plan.success)
            const claimed = yield* fromResult(claimArtifact(row, plan.success))
            return Store.ClaimResult.Claimed({ claim: claimed })
          })
        ),
        Store.ClaimResult.Unknown
      )
      if (result._tag !== "Claimed") {
        return result
      }
      // The commit response may have consumed the reserved lease. One bounded DB-time read,
      // not a process-clock inference or a second claim. Unknown lets the worker reconcile.
      return yield* adapter
        .ownedTransaction((query) => dbTime(query))
        .pipe(
          Effect.map((now) =>
            Lifecycle.usableLease(result.claim.snapshot, now, budget)
              ? result
              : Store.ClaimResult.Unknown()
          ),
          Effect.catchTags({
            PostgreSqlFailure: () => Effect.succeed(Store.ClaimResult.Unknown())
          })
        )
    })
  const reconcileClaim: Store.JobStoreService<PostgreSqlError>["reconcileClaim"] = (
    token
  ) =>
    Effect.gen(function* () {
      yield* decode(Lifecycle.LeaseToken, token)
      return yield* unknownResult(
        adapter.ownedTransaction((query) =>
          Effect.gen(function* () {
            // One statement snapshots row and DB time consistently, no write authority from absence.
            const row = (yield* query.query(
              `${select.replace("SELECT j.*", "SELECT t.db_now,j.*")}, LATERAL (SELECT floor(extract(epoch FROM clock_timestamp())*1000)::bigint AS db_now) t
        WHERE j.lease_token=$1`,
              [token]
            ))[0]
            if (row === undefined) {
              return Store.ClaimReconciliation.NotOwned()
            }
            const stored = yield* fromResult(snapshot(row))
            const observed = yield* fromResult(claimArtifact(row, stored))
            const observation = yield* Schema.decodeUnknownEffect(ObservationRow)(
              row
            ).pipe(Effect.mapError(inputError))
            return yield* fromResult(
              Reconciliation.inspectClaim(token, observed, observation.dbNow, budget)
            )
          })
        ),
        Store.ClaimReconciliation.Unknown
      )
    })
  const release: Store.JobStoreService<PostgreSqlError>["release"] = (input, phase) =>
    Effect.gen(function* () {
      const ownership = { ...(yield* decode(Lifecycle.JobOwnership, input)) }
      if (phase !== "BeforeExecution") {
        return yield* inputError()
      }
      return yield* unknownResult(
        adapter.ownedTransaction((query) =>
          Effect.gen(function* () {
            const row = (yield* locked(query, ownership.jobId))[0]
            if (row === undefined) {
              return yield* new Store.JobOwnershipLost()
            }
            const before = yield* fromResult(snapshot(row))
            const now = yield* dbTime(query)
            if (!Lifecycle.isOwned(before, ownership, now)) {
              return yield* new Store.JobOwnershipLost()
            }
            const after = yield* fromResult(
              Lifecycle.release(before, ownership, now, phase)
            )
            yield* writeSnapshot(query, jobs, after)
            return Store.FinalizationResult.Applied()
          })
        ),
        Store.FinalizationResult.Unknown
      )
    })
  const finalize = (input: Store.FinalizationRequest, result?: EncodedJobPayload) =>
    Effect.gen(function* () {
      const request = yield* finalizationInput(input)
      if (
        result !== undefined &&
        (flow === undefined || request.finalization._tag !== "Complete")
      ) {
        return yield* inputError()
      }
      const encoded = result === undefined ? undefined : yield* snapshotResult(result)
      const beforeOwnership = yield* fromResult(Lifecycle.ownershipOf(request.before))
      if (
        !Schema.toEquivalence(Lifecycle.JobOwnership)(beforeOwnership, request.ownership)
      ) {
        return yield* inputError()
      }
      let confirmed: "Completed" | "RetryScheduled" | "Dead" | "Isolated" | undefined
      return yield* unknownResult(
        adapter.ownedTransaction((query) =>
          Effect.gen(function* () {
            const parent =
              flow === undefined
                ? undefined
                : yield* flow.lockParent(query, request.ownership.jobId)
            const row = (yield* locked(query, request.ownership.jobId))[0]
            if (row === undefined) {
              return yield* new Store.JobOwnershipLost()
            }
            const before = yield* fromResult(snapshot(row))
            const now = yield* dbTime(query)
            if (
              !Lifecycle.isOwned(before, request.ownership, now) ||
              !Schema.toEquivalence(Lifecycle.JobSnapshot)(before, request.before)
            ) {
              return yield* new Store.JobOwnershipLost()
            }
            if (
              flow !== undefined &&
              parent === undefined &&
              (row.operation === childOperation || encoded !== undefined)
            ) {
              return yield* invalidArtifact()
            }
            const after = yield* fromResult(
              Lifecycle.finalize(before, request.ownership, request.finalization, now)
            )
            yield* writeSnapshot(query, jobs, after)
            if (writeHistory !== undefined) {
              yield* writeHistory(query, "Finalization", after)
            }
            if (
              flow !== undefined &&
              parent !== undefined &&
              (after.state === "Completed" ||
                after.state === "Dead" ||
                after.state === "Isolated")
            ) {
              const receipt = yield* Effect.fromResult(
                Result.mapError(encodeFinalizationReceipt(request), inputError)
              )
              yield* flow.settle(
                query,
                parent,
                after.jobId,
                after.state,
                now,
                encoded,
                receipt
              )
            }
            if (
              after.state === "Completed" ||
              after.state === "RetryScheduled" ||
              after.state === "Dead" ||
              after.state === "Isolated"
            ) {
              confirmed = after.state
            }
            return Store.FinalizationResult.Applied()
          })
        ),
        Store.FinalizationResult.Unknown
      ).pipe(
        Effect.tap((result) =>
          result._tag === "Applied" && confirmed !== undefined
            ? confirmedTransition(confirmed)
            : Effect.void
        )
      )
    })
  const reconcileFinalization = (
    input: Store.FinalizationRequest,
    result?: EncodedJobPayload
  ) =>
    Effect.gen(function* () {
      const request = yield* finalizationInput(input)
      if (
        result !== undefined &&
        (flow === undefined || request.finalization._tag !== "Complete")
      ) {
        return yield* inputError()
      }
      const encoded = result === undefined ? undefined : yield* snapshotResult(result)
      return yield* unknownResult(
        adapter.ownedTransaction((query) =>
          Effect.gen(function* () {
            // LEFT JOIN a singleton guarantees time evidence even when the original row is absent.
            const rows = yield* query.query(
              `SELECT j.*,floor(extract(epoch FROM clock_timestamp())*1000)::bigint AS db_now
        FROM (VALUES (1)) t(n) LEFT JOIN ${jobs} j ON j.id=$1`,
              [request.ownership.jobId]
            )
            const row = rows[0]
            if (row === undefined) {
              return yield* new Store.JobStoreProtocolError({
                reason: "invalid-artifact"
              })
            }
            const observed = row.id === null ? null : yield* fromResult(snapshot(row))
            const observation = yield* Schema.decodeUnknownEffect(ObservationRow)(
              row
            ).pipe(Effect.mapError(inputError))
            const status = yield* fromResult(
              Reconciliation.inspectFinalization(request, observed, observation.dbNow)
            )
            if (
              status._tag === "Applied" &&
              flow !== undefined &&
              observed !== null &&
              (encoded !== undefined ||
                (row.operation === childOperation &&
                  (observed.state === "Completed" ||
                    observed.state === "Dead" ||
                    observed.state === "Isolated"))) &&
              !(yield* flow.settlementMatches(query, request, observed.state, encoded))
            ) {
              return Store.FinalizationReconciliation.Unknown()
            }
            return status
          })
        ),
        Store.FinalizationReconciliation.Unknown
      )
    })
  const recoverExpired: Store.JobStoreService<PostgreSqlError>["recoverExpired"] = (
    queue,
    limit
  ) =>
    Effect.gen(function* () {
      yield* decode(QueueName, queue)
      yield* decode(Lifecycle.BatchLimit, limit)
      // Number-only core port: uncertain recovery is an explicit Unknown error, NEVER a
      // fabricated zero or success and NEVER replayed by this adapter.
      return yield* adapter.ownedTransaction((query) =>
        Effect.gen(function* () {
          const now = yield* dbTime(query)
          if (flow !== undefined) {
            const candidates = yield* flow.expiredCandidates(
              query,
              queue,
              now,
              limit,
              parent !== undefined
            )
            let recovered = 0
            for (const candidate of candidates) {
              const id = yield* decode(JobId, candidate.id)
              const parent = yield* flow.lockParent(query, id)
              const [row] = yield* query.query(
                `SELECT * FROM ${jobs} WHERE id=$1 AND queue=$2 AND state='Active' AND lease_expires_at <= $3
                   FOR UPDATE SKIP LOCKED`,
                [id, queue, now]
              )
              if (row === undefined) {
                continue
              }
              if (parent === undefined && row.operation === childOperation) {
                return yield* invalidArtifact()
              }
              const lockedAt = yield* dbTime(query)
              const plan = Result.flatMap(snapshot(row), (stored) =>
                Lifecycle.recoverExpired(stored, lockedAt)
              )
              if (Result.isFailure(plan)) {
                yield* isolate(query, jobs, id, lockedAt)
                if (parent !== undefined) {
                  yield* flow.settle(query, parent, id, "Isolated", lockedAt)
                }
              } else {
                yield* writeSnapshot(query, jobs, plan.success)
                if (writeHistory !== undefined) {
                  yield* writeHistory(query, "LeaseRecovery", plan.success)
                }
                if (parent !== undefined && plan.success.state === "Dead") {
                  yield* flow.settle(query, parent, id, "Dead", lockedAt)
                }
              }
              recovered++
            }
            return recovered
          }
          const rows = yield* query.query(
            `SELECT * FROM ${jobs} WHERE state='Active' AND lease_expires_at <= $1 AND queue=$2
        ORDER BY lease_expires_at,id LIMIT $3 FOR UPDATE SKIP LOCKED`,
            [now, queue, limit]
          )
          for (const row of rows) {
            const plan = Result.flatMap(snapshot(row), (stored) =>
              Lifecycle.recoverExpired(stored, now)
            )
            if (Result.isFailure(plan)) {
              yield* isolate(query, jobs, row.id, now)
            } else {
              yield* writeSnapshot(query, jobs, plan.success)
              if (writeHistory !== undefined) {
                yield* writeHistory(query, "LeaseRecovery", plan.success)
              }
            }
          }
          return rows.length
        })
      )
    })
  return {
    claim,
    reconcileClaim,
    release,
    finalize,
    reconcileFinalization,
    recoverExpired
  } satisfies Store.JobStoreService<PostgreSqlError>
}

export const makeCleanup = (
  adapter: ApplicationAdapter,
  jobs: string,
  flow?: FlowRelations
): Store.JobCleanupService<PostgreSqlError> => ({
  cleanup: (limit) =>
    Effect.gen(function* () {
      yield* decode(Lifecycle.BatchLimit, limit)
      return yield* adapter.ownedTransaction((query) =>
        Effect.gen(function* () {
          const now = yield* dbTime(query)
          // SQL narrows only terminal states; validated policies decide actual eligibility.
          // Scan/delete bound is identical; invalid or Forever rows are not automatic purges.
          // Roots have their own bounded deletion operation. Allow released
          // children only after both their membership and live root are gone.
          const pinned =
            flow === undefined
              ? ""
              : `AND NOT EXISTS (SELECT 1 FROM ${flow.roots} r WHERE r.parent_job_id=j.id
              OR (j.operation=$3 AND r.parent_job_id=j.operation_id))
            AND NOT EXISTS (SELECT 1 FROM ${flow.members} m WHERE m.child_job_id=j.id)`
          const rows = yield* query.query(
            `SELECT j.* FROM ${jobs} j WHERE j.state IN ('Completed','Dead') AND j.cleanup_at <= $1 ${pinned}
        ORDER BY j.cleanup_at,j.id LIMIT $2 FOR UPDATE OF j SKIP LOCKED`,
            flow === undefined ? [now, limit] : [now, limit, childOperation]
          )
          let removed = 0
          for (const row of rows) {
            const eligible = Result.flatMap(snapshot(row), (stored) =>
              Lifecycle.cleanupEligible(stored, now)
            )
            if (Result.isSuccess(eligible) && eligible.success) {
              yield* query.query(`DELETE FROM ${jobs} WHERE id=$1`, [row.id])
              removed++
            }
          }
          return removed
        })
      )
    }).pipe(observe("cleanup", "committed"))
})
