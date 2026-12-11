import { Clock, Effect, Result, Schema } from "effect"
import { JobId } from "../../../src/JobId.js"
import * as Lifecycle from "../../../src/JobLifecycle.js"
import * as Policy from "../../../src/JobPolicy.js"
import {
  ClaimResult,
  ClaimReconciliation,
  FinalizationResult,
  FinalizationReconciliation,
  JobOwnershipLost
} from "../../../src/JobStore.js"
import { JobPolicyIncompatible, type PreparedJob } from "../../../src/JobContract.js"
import type {
  JobStoreService,
  ClaimRequest,
  FinalizationRequest
} from "../../../src/JobStore.js"

const epoch = 1_725_000_000_000
const snapshotEquals = Schema.toEquivalence(Lifecycle.JobSnapshot)

/** In-memory state machine for worker scenarios and the reserve boundary contract.
 * Uses fixture order and models no SQL transaction, durability or lock contention.
 */
export const harness = (
  prepared: ReadonlyArray<PreparedJob> = [],
  responseBudget = 100
) => {
  const rows = prepared.map((job, index) => ({
    prepared: job as unknown,
    snapshot: {
      jobId: Schema.decodeSync(JobId)(`worker-job-${index + 1}`),
      policy: job.policy,
      state: "Pending" as const,
      availableAt: job.availableAt ?? epoch,
      updatedAt: epoch,
      createdAt: epoch,
      finalizedAttempts: 0,
      stalledCount: 0,
      lifecycleVersion: 0,
      leaseToken: null,
      leaseExpiresAt: null,
      completedAt: null,
      lastFailureCode: null
    } as Lifecycle.JobSnapshot
  }))
  const calls = {
    claims: [] as Array<ClaimRequest>,
    recoveries: [] as Array<number>,
    releases: 0,
    finalizations: [] as Array<FinalizationRequest>,
    claimReconciliations: [] as Array<string>,
    finalizationReconciliations: [] as Array<FinalizationRequest>
  }
  let locked = false
  const atomic = <A>(body: (now: number) => A) =>
    Clock.currentTimeMillis.pipe(
      Effect.map((now) => {
        locked = true
        try {
          return body(epoch + now)
        } finally {
          locked = false
        }
      })
    )
  const claimOf = (row: (typeof rows)[number]) => ({
    snapshot: row.snapshot,
    ownership: Result.getOrThrow(Lifecycle.ownershipOf(row.snapshot)),
    prepared: row.prepared
  })
  const store: JobStoreService<JobOwnershipLost> = {
    claim: (request) =>
      atomic<Result.Result<ClaimResult, JobPolicyIncompatible>>((now) => {
        calls.claims.push(request)
        const row = rows.find((row) => {
          const job = prepared[rows.indexOf(row)]!
          return (
            (row.snapshot.state === "Pending" ||
              row.snapshot.state === "RetryScheduled") &&
            row.snapshot.availableAt <= now &&
            request.supportedCatalog.some(
              (entry) =>
                entry.queue === job.catalog.queue &&
                entry.name === job.catalog.name &&
                entry.version === job.catalog.version
            )
          )
        })
        if (row === undefined) {
          return Result.succeed(ClaimResult.Empty())
        }
        const reserveMillis =
          row.snapshot.policy.leaseDurationMillis -
          row.snapshot.policy.attemptTimeoutMillis
        if (reserveMillis < responseBudget) {
          return Result.fail(
            new JobPolicyIncompatible({ reserveMillis, requiredMillis: responseBudget })
          )
        }
        const next = Lifecycle.claim(
          row.snapshot,
          request.leaseToken,
          now,
          responseBudget
        )
        if (Result.isFailure(next)) {
          return Result.succeed(ClaimResult.Empty())
        }
        row.snapshot = next.success
        return Result.succeed(ClaimResult.Claimed({ claim: claimOf(row) }))
      }).pipe(Effect.flatMap(Effect.fromResult)),
    reconcileClaim: (token) =>
      atomic((now) => {
        calls.claimReconciliations.push(token)
        const row = rows.find((row) => row.snapshot.leaseToken === token)
        if (row === undefined) {
          return ClaimReconciliation.NotOwned()
        }
        return Lifecycle.usableLease(row.snapshot, now, responseBudget)
          ? ClaimReconciliation.Owned({ claim: claimOf(row) })
          : ClaimReconciliation.InsufficientLease({ ownership: claimOf(row).ownership })
      }),
    release: (ownership, phase) =>
      atomic((now) => {
        calls.releases++
        const row = rows.find((row) => row.snapshot.jobId === ownership.jobId)!
        const next = Lifecycle.release(row.snapshot, ownership, now, phase)
        if (Result.isFailure(next)) {
          return false
        }
        row.snapshot = next.success
        return true
      }).pipe(
        Effect.flatMap((applied) =>
          applied
            ? Effect.succeed(FinalizationResult.Applied())
            : Effect.fail(new JobOwnershipLost())
        )
      ),
    finalize: (request) =>
      atomic((now) => {
        calls.finalizations.push(request)
        const row = rows.find((row) => row.snapshot.jobId === request.ownership.jobId)
        if (row === undefined || !snapshotEquals(row.snapshot, request.before)) {
          return false
        }
        const next = Lifecycle.finalize(
          row.snapshot,
          request.ownership,
          request.finalization,
          now
        )
        if (Result.isFailure(next)) {
          return false
        }
        row.snapshot = next.success
        return true
      }).pipe(
        Effect.flatMap((applied) =>
          applied
            ? Effect.succeed(FinalizationResult.Applied())
            : Effect.fail(new JobOwnershipLost())
        )
      ),
    reconcileFinalization: (request) =>
      atomic((now) => {
        calls.finalizationReconciliations.push(request)
        const row = rows.find((row) => row.snapshot.jobId === request.ownership.jobId)
        if (row === undefined) {
          return FinalizationReconciliation.OwnershipLost()
        }
        if (Lifecycle.isOwned(row.snapshot, request.ownership, now)) {
          return snapshotEquals(row.snapshot, request.before)
            ? FinalizationReconciliation.StillOwned()
            : FinalizationReconciliation.OwnershipLost()
        }
        const expected = Lifecycle.finalize(
          request.before,
          request.ownership,
          request.finalization,
          row.snapshot.updatedAt
        )
        return Result.isSuccess(expected) &&
          snapshotEquals(expected.success, row.snapshot)
          ? FinalizationReconciliation.Applied()
          : FinalizationReconciliation.OwnershipLost()
      }),
    recoverExpired: (queue, limit) =>
      atomic((now) => {
        calls.recoveries.push(limit)
        let count = 0
        for (const row of rows) {
          if ((row.prepared as PreparedJob).catalog.queue !== queue) {
            continue
          }
          if (count === limit) {
            break
          }
          const next = Lifecycle.recoverExpired(row.snapshot, now)
          if (Result.isSuccess(next)) {
            row.snapshot = next.success
            count++
          }
        }
        return count
      })
  }
  return { rows, calls, store, isLocked: () => locked }
}

export const policy = Policy.defaultPolicy
