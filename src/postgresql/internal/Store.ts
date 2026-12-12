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
import { ClaimContended } from "../../internal/worker/Capability.js"
import { ResultArtifact } from "../../internal/flow/Results.js"
import { JobId } from "../../JobId.js"
import { PostgreSqlFailure } from "../PostgreSqlTransaction.js"
import type {
  ApplicationAdapter,
  PostgreSqlError,
  TransactionQuery
} from "../PostgreSqlTransaction.js"
import {
  claimArtifact,
  dbTime,
  dbTimeSql,
  decodeDbTime,
  fromResult,
  snapshot,
  writeSnapshot
} from "./Rows.js"

import type { makeHistoryWriter } from "./AttemptHistory.js"
import type { make as makeFlow } from "./Flow.js"
import type { FlowRelations } from "./FlowSchema.js"
import {
  mixedClaimAttempts,
  type MixedClaimCandidate,
  type MixedRouting
} from "./MixedRouting.js"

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
  unknown: () => B,
  mayHaveWritten?: () => boolean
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
        reason.error.commitKnowledge === "Unknown" &&
        (mayHaveWritten === undefined || mayHaveWritten())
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

const makeStorage = (
  adapter: ApplicationAdapter,
  jobs: string,
  payloads: string,
  budget: number,
  writeHistory?: ReturnType<typeof makeHistoryWriter>,
  flow?: ReturnType<typeof makeFlow>,
  parent?: JobAddress,
  mixed?: MixedRouting,
  readClaimObservation?: TransactionQuery["query"]
) => {
  const select = `SELECT j.*,p.format_version,p.payload,p.projection FROM ${jobs} j LEFT JOIN ${payloads} p ON p.job_id=j.id`
  const claimSelect =
    mixed === undefined
      ? select
      : `${select.replace(" FROM ", `${mixed.projection} FROM `)} ${mixed.joins}`
  const locked = (query: TransactionQuery, id: string) =>
    query.query(`${select} WHERE j.id=$1 FOR UPDATE OF j`, [id])
  const artifact = Effect.fnUntraced(function* (
    row: Record<string, unknown>,
    after: Lifecycle.JobSnapshot
  ) {
    const claim = yield* fromResult(claimArtifact(row, after))
    return mixed === undefined
      ? claim
      : yield* Effect.fromResult(mixed.attach(claim, row.mixed_route))
  })
  const invalidArtifact = () =>
    new Store.JobStoreProtocolError({ reason: "invalid-artifact" })
  const quarantineClaim = Effect.fnUntraced(function* (
    query: TransactionQuery,
    row: Record<string, unknown>,
    now: number,
    writing?: () => void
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
    writing?.()
    yield* isolate(query, jobs, row.id, now)
  })
  const planLease = Effect.fnUntraced(function* (
    row: Record<string, unknown>,
    token: string,
    now: number
  ) {
    const before = snapshot(row)
    if (Result.isFailure(before)) {
      return undefined
    }
    const { leaseDurationMillis, attemptTimeoutMillis } = before.success.policy
    const reserveMillis = leaseDurationMillis - attemptTimeoutMillis
    if (reserveMillis < budget) {
      return yield* new JobPolicyIncompatible({ reserveMillis, requiredMillis: budget })
    }
    if (leaseDurationMillis > maximumMillis - now) {
      return yield* new JobPolicyIncompatible()
    }
    const plan = Lifecycle.claim(before.success, token, now, budget)
    return Result.isSuccess(plan) ? plan.success : undefined
  })
  const writeLease = Effect.fnUntraced(function* (
    query: TransactionQuery,
    row: Record<string, unknown>,
    plan: Lifecycle.JobSnapshot,
    writing?: () => void
  ) {
    const claimed = yield* artifact(row, plan)
    writing?.()
    yield* writeSnapshot(query, jobs, plan)
    return Store.ClaimResult.Claimed({ claim: claimed })
  })
  const verifyClaim = (result: Store.ClaimResult) => {
    if (result._tag !== "Claimed") {
      return Effect.succeed(result)
    }
    // The commit response may consume the reserved lease. Read DB time once.
    const clock =
      readClaimObservation === undefined
        ? adapter.ownedTransaction(dbTime)
        : readClaimObservation(dbTimeSql).pipe(Effect.flatMap(decodeDbTime))
    return clock.pipe(
      Effect.map((now) =>
        Lifecycle.usableLease(result.claim.snapshot, now, budget)
          ? result
          : Store.ClaimResult.Unknown()
      ),
      Effect.catchCause((cause) => {
        const [reason] = cause.reasons
        if (
          cause.reasons.length === 1 &&
          reason !== undefined &&
          Cause.isFailReason(reason) &&
          reason.error instanceof PostgreSqlFailure
        ) {
          // A failed observation cannot settle an already acknowledged claim.
          return Effect.succeed(Store.ClaimResult.Unknown())
        }
        return Effect.failCause(cause)
      })
    )
  }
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
              `${claimSelect} WHERE j.queue=$1 AND (${supported})
        AND j.state IN ('Pending','RetryScheduled') AND j.available_at <= $2 ${scope}
        ORDER BY j.available_at,j.id LIMIT 1 FOR UPDATE OF j SKIP LOCKED`,
              params
            ))[0]
            if (row === undefined) {
              return Store.ClaimResult.Empty()
            }
            const plan = yield* planLease(row, request.leaseToken, now)
            if (plan === undefined) {
              yield* quarantineClaim(query, row, now)
              return undefined
            }
            return yield* writeLease(query, row, plan)
          })
        ),
        Store.ClaimResult.Unknown
      )
      if (result === undefined) {
        yield* confirmedTransition("Isolated")
        return Store.ClaimResult.Empty()
      }
      return yield* verifyClaim(result)
    })
  const claimIndexed: Store.JobStoreService<PostgreSqlError | ClaimContended>["claim"] = (
    input
  ) =>
    Effect.suspend(() => {
      const validated = Store.validateClaimRequest(input)
      if (Result.isFailure(validated)) {
        return Effect.fail(validated.failure)
      }
      if (mixed === undefined || flow === undefined) {
        return Effect.fail(inputError())
      }
      const { queue, supportedCatalog, leaseToken } = validated.success
      const keys = mixed.keysFor(queue, supportedCatalog)
      const skipped: Array<string> = []
      let mayHaveWritten = false
      let quarantined = false
      const writing = () => {
        mayHaveWritten = true
      }
      const lockCandidate = (
        query: TransactionQuery,
        candidate: MixedClaimCandidate,
        expectedParent: JobId
      ) =>
        query.query(
          `${claimSelect} WHERE j.id=$1 AND j.queue=$2 AND j.mixed_route_key=$3::jsonb
            AND j.available_at=$4 AND j.lifecycle_version=$5 AND ${mixed.matches}
            AND j.state IN ('Pending','RetryScheduled')
            AND m.parent_job_id=$6
            FOR UPDATE OF j SKIP LOCKED`,
          [
            candidate.id,
            queue,
            JSON.stringify(candidate.mixed_route_key),
            candidate.available_at,
            candidate.lifecycle_version,
            expectedParent
          ]
        )
      return unknownResult(
        Effect.gen(function* () {
          for (let attempt = 0; attempt < mixedClaimAttempts; attempt++) {
            const selected = yield* adapter.ownedTransaction((query) =>
              Effect.gen(function* () {
                const observation = yield* mixed.selectCandidate(
                  query,
                  queue,
                  keys,
                  skipped
                )
                if (observation === undefined) {
                  return { _tag: "NoCandidate" } as const
                }
                const { candidate, lockedAt, row } = observation
                if (lockedAt === null || candidate.available_at > BigInt(lockedAt)) {
                  return { _tag: "Miss", id: candidate.id } as const
                }
                const plan = yield* planLease(row, leaseToken, lockedAt)
                if (plan !== undefined) {
                  return yield* writeLease(query, row, plan, writing)
                }
                if (candidate.mixed_route_key._tag === "Child") {
                  const parentId = yield* decode(JobId, row.operation_id)
                  return { _tag: "QuarantineChild", candidate, parentId } as const
                }
                yield* quarantineClaim(query, row, lockedAt, writing)
                return { _tag: "Quarantined" } as const
              })
            )
            if (selected._tag === "QuarantineChild") {
              // The first transaction has closed. Only the parent-first transaction
              // may isolate and settle the child, using freshly checked evidence.
              const { candidate, parentId } = selected
              const isolated = yield* adapter.ownedTransaction((query) =>
                Effect.gen(function* () {
                  const parent = yield* flow.lockParent(query, candidate.id, parentId)
                  if (parent === undefined) {
                    return undefined
                  }
                  const [row] = yield* lockCandidate(query, candidate, parent.id)
                  if (row === undefined) {
                    return undefined
                  }
                  const now = yield* dbTime(query)
                  if (
                    candidate.available_at > BigInt(now) ||
                    (yield* planLease(row, leaseToken, now)) !== undefined
                  ) {
                    return undefined
                  }
                  writing()
                  yield* isolate(query, jobs, candidate.id, now)
                  const parentTransition = yield* flow.settle(
                    query,
                    parent,
                    candidate.id,
                    "Isolated",
                    now
                  )
                  return { parentTransition }
                })
              )
              quarantined ||= isolated !== undefined
              // Acknowledged quarantine cannot make a later preview ambiguous.
              mayHaveWritten = false
              if (isolated === undefined) {
                skipped.push(candidate.id)
              } else {
                yield* confirmedTransition("Isolated")
                if (isolated.parentTransition !== undefined) {
                  yield* confirmedTransition(isolated.parentTransition)
                }
              }
              continue
            }
            if (selected._tag === "Quarantined") {
              quarantined = true
              mayHaveWritten = false
              yield* confirmedTransition("Isolated")
              continue
            }
            // A miss consumes one short transaction; it never carries a lock into the next attempt.
            if (selected._tag === "Miss") {
              skipped.push(selected.id)
              continue
            }
            if (selected._tag === "NoCandidate") {
              if (skipped.length === 0) {
                return Store.ClaimResult.Empty()
              }
              break
            }
            return yield* verifyClaim(selected)
          }
          return yield* new ClaimContended()
        }),
        Store.ClaimResult.Unknown,
        () => mayHaveWritten
      ).pipe(
        Effect.timeoutOrElse({
          duration: budget,
          orElse: (): Effect.Effect<
            Store.ClaimResult,
            ClaimContended | PostgreSqlFailure
          > =>
            mayHaveWritten
              ? Effect.succeed(Store.ClaimResult.Unknown())
              : skipped.length > 0 || quarantined
                ? Effect.fail(new ClaimContended())
                : Effect.fail(new PostgreSqlFailure({ commitKnowledge: "NotCommitted" }))
        })
      )
    })
  const reconcileClaim: Store.JobStoreService<PostgreSqlError>["reconcileClaim"] = (
    token
  ) =>
    Effect.gen(function* () {
      yield* decode(Lifecycle.LeaseToken, token)
      const observeToken = (read: TransactionQuery["query"]) =>
        Effect.gen(function* () {
          // One statement snapshots row and DB time consistently, no write authority from absence.
          const [row] = yield* read(
            `${claimSelect.replace("SELECT j.*", "SELECT t.db_now,j.*")}, LATERAL (SELECT floor(extract(epoch FROM clock_timestamp())*1000)::bigint AS db_now) t
        WHERE j.lease_token=$1`,
            [token]
          )
          if (row === undefined) {
            return Store.ClaimReconciliation.NotOwned()
          }
          const stored = yield* fromResult(snapshot(row))
          const observed = yield* artifact(row, stored)
          const observation = yield* Schema.decodeUnknownEffect(ObservationRow)(row).pipe(
            Effect.mapError(inputError)
          )
          return yield* fromResult(
            Reconciliation.inspectClaim(token, observed, observation.dbNow, budget)
          )
        })
      return yield* unknownResult(
        readClaimObservation === undefined
          ? adapter.ownedTransaction((query) =>
              observeToken((text, params) => query.query(text, params))
            )
          : observeToken(readClaimObservation),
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
      let parentTransition: "Dead" | undefined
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
              parentTransition = yield* flow.settle(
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
        Effect.tap(
          Effect.fnUntraced(function* (result) {
            if (result._tag === "Applied") {
              if (confirmed !== undefined) {
                yield* confirmedTransition(confirmed)
              }
              if (parentTransition !== undefined) {
                yield* confirmedTransition(parentTransition)
              }
            }
          })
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
              Reconciliation.inspectTransition(request, observed, observation.dbNow)
            )
            if (status !== "MatchingSnapshot") {
              return status
            }
            if (
              flow !== undefined &&
              observed !== null &&
              (encoded !== undefined ||
                (row.operation === childOperation &&
                  (observed.state === "Completed" ||
                    observed.state === "Dead" ||
                    observed.state === "Isolated")))
            ) {
              return (yield* flow.settlementMatches(
                query,
                request,
                observed.state,
                encoded
              ))
                ? Store.FinalizationReconciliation.Applied()
                : Store.FinalizationReconciliation.Unknown()
            }
            return Reconciliation.withoutReceipt(request)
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
            const candidates = yield* mixed === undefined
              ? flow.expiredCandidates(query, queue, now, limit, parent !== undefined)
              : mixed.expired(query, queue, now, limit, mixed.keysFor(queue))
            let recovered = 0
            for (const candidate of candidates) {
              const id = yield* decode(JobId, candidate.id)
              const parent = yield* flow.lockParent(query, id)
              // Recheck the route while acquiring the child lock, after the parent lock.
              const params: Array<unknown> = [id, queue, now]
              const scope =
                mixed === undefined
                  ? ""
                  : `AND j.mixed_route_key=$${params.push(JSON.stringify(candidate.mixed_route_key))}::jsonb AND ${mixed.matches}`
              const [row] = yield* query.query(
                `SELECT j.* FROM ${jobs} j ${mixed?.joins ?? ""}
                   WHERE j.id=$1 AND j.queue=$2 AND j.state='Active' AND j.lease_expires_at <= $3 ${scope}
                   FOR UPDATE OF j SKIP LOCKED`,
                params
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
                // The scan's cutoff is not a lease fence. DB time can move
                // backwards while we acquire the parent and child locks.
                if (plan.failure.reason === "not-eligible") {
                  continue
                }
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
    claimIndexed,
    reconcileClaim,
    release,
    finalize,
    reconcileFinalization,
    recoverExpired
  } satisfies Store.JobStoreService<PostgreSqlError> & {
    readonly claimIndexed: typeof claimIndexed
  }
}

export const makeStore = (
  adapter: ApplicationAdapter,
  jobs: string,
  payloads: string,
  budget: number,
  writeHistory?: ReturnType<typeof makeHistoryWriter>,
  flow?: ReturnType<typeof makeFlow>,
  parent?: JobAddress
) => {
  const { claimIndexed: _, ...store } = makeStorage(
    adapter,
    jobs,
    payloads,
    budget,
    writeHistory,
    flow,
    parent
  )
  return store
}

export const makeMixedStore = (
  adapter: ApplicationAdapter & {
    readonly readClaimObservation?: TransactionQuery["query"]
  },
  jobs: string,
  payloads: string,
  budget: number,
  flow: ReturnType<typeof makeFlow>,
  mixed: MixedRouting
) => {
  const {
    claim: _,
    claimIndexed,
    ...store
  } = makeStorage(
    adapter,
    jobs,
    payloads,
    budget,
    undefined,
    flow,
    undefined,
    mixed,
    adapter.readClaimObservation
  )
  return { ...store, claim: claimIndexed }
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
