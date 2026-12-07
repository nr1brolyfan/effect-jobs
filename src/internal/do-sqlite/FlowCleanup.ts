/** Bounded opt-in maintenance for the isolated flow layout. */
import { Effect, Result, Schema } from "effect"
import { JobId } from "../../JobId.js"
import { BatchLimit, cleanupEligible } from "../../JobLifecycle.js"
import { JobStoreProtocolError } from "../../JobStore.js"
import { childOperation, maximumChildren } from "../flow/Plan.js"
import { cleanupDue, cleanupStates, decodeRoot } from "./Flow.js"
import { checkFlowLayout } from "./FlowReadiness.js"
import { attemptSql, storageTime, type Storage } from "./Storage.js"
import { snapshot, workerTransactions } from "./Store.js"

const Limits = Schema.Struct({
  roots: BatchLimit,
  memberships: Schema.Int.pipe(
    Schema.check(Schema.isBetween({ minimum: 0, maximum: 2048 }))
  )
})
export type CleanupLimits = typeof Limits.Type
const decodeLimits = Schema.decodeUnknownResult(Limits, { onExcessProperty: "error" })
const invalidInput = () => new JobStoreProtocolError({ reason: "invalid-input" })
const invalidArtifact = () => new JobStoreProtocolError({ reason: "invalid-artifact" })

export const makeFlowCleanup = (native: Storage) => {
  const { sql } = native
  const { transact, sync } = workerTransactions(native)
  const deleteJob = (id: JobId) =>
    Result.gen(function* () {
      // Base SQLite payloads have a NO ACTION reference. Delete the one owned
      // payload first; any later FK rejection rolls it back in the same transaction.
      yield* attemptSql(() => sql.exec("DELETE FROM payloads WHERE jobId=?", id))
      const jobs = yield* attemptSql(() =>
        sql.exec("DELETE FROM jobs WHERE jobId=? RETURNING jobId", id).toArray()
      )
      if (jobs.length !== 1) {
        return yield* Result.fail(invalidArtifact())
      }
    })

  const cleanupFlows = (input: CleanupLimits) =>
    transact(() =>
      Result.gen(function* () {
        const limits = yield* Result.mapError(decodeLimits(input), invalidInput)
        yield* checkFlowLayout(sql)
        const now = yield* storageTime(sql)
        const rows = yield* attemptSql(() =>
          sql
            .exec(
              `SELECT j.*, r.joinPolicy, r.phase, r.publicationId
       FROM jobs j INDEXED BY flowCleanupDue JOIN flowRoots r ON r.parentJobId=j.jobId
        WHERE ${cleanupStates} AND (${cleanupDue}) <= ? AND r.phase <> 'WaitingChildren'
          AND COALESCE(r.reconcileUntil,0) <= ?
       ORDER BY (${cleanupDue}), j.jobId LIMIT ?`,
              now,
              now,
              limits.roots
            )
            .toArray()
        )
        let rootsDeleted = 0
        let membershipsDeleted = 0
        for (const row of rows) {
          const stored = yield* snapshot(row)
          const eligible = yield* Result.mapError(
            cleanupEligible(stored, now),
            invalidArtifact
          )
          if (!eligible) {
            continue
          }
          const root = yield* Result.mapError(decodeRoot(row), invalidArtifact)
          if (stored.state === "Completed" && root.phase !== "Collect") {
            return yield* Result.fail(invalidArtifact())
          }
          const { total, unresolved } = yield* attemptSql(() =>
            sql
              .exec(
                `SELECT count(*) AS total,
         count(*) FILTER (WHERE m.outcome IS NULL OR m.outcome IS NOT j.state
           OR j.operation IS NOT ? OR j.operationId IS NOT m.parentJobId) AS unresolved
         FROM flowMembers m LEFT JOIN jobs j ON j.jobId=m.childJobId WHERE m.parentJobId=?`,
                childOperation,
                stored.jobId
              )
              .one()
          )
          if (
            typeof total !== "number" ||
            !Number.isInteger(total) ||
            total < 0 ||
            total > maximumChildren ||
            unresolved !== 0 ||
            (root.phase === "FanOut" && total !== 0)
          ) {
            return yield* Result.fail(invalidArtifact())
          }
          if (total > limits.memberships - membershipsDeleted) {
            continue
          }
          yield* deleteJob(stored.jobId)
          rootsDeleted++
          membershipsDeleted += total
        }
        return { rootsDeleted, membershipsDeleted } as const
      })
    ).pipe(Effect.tap((result) => (result.rootsDeleted === 0 ? Effect.void : sync)))

  const cleanupDetachedChildren = (limitInput: number) =>
    transact(() =>
      Result.gen(function* () {
        if (!Schema.is(BatchLimit)(limitInput)) {
          return yield* Result.fail(invalidInput())
        }
        yield* checkFlowLayout(sql)
        const now = yield* storageTime(sql)
        const rows = yield* attemptSql(() =>
          sql
            .exec(
              `SELECT j.* FROM jobs j INDEXED BY flowCleanupDue WHERE ${cleanupStates} AND (${cleanupDue}) <= ?
       AND j.operation=? AND NOT EXISTS (SELECT 1 FROM flowMembers m WHERE m.childJobId=j.jobId)
       AND NOT EXISTS (SELECT 1 FROM flowRoots r WHERE r.parentJobId=j.operationId OR r.parentJobId=j.jobId)
       ORDER BY (${cleanupDue}), j.jobId LIMIT ?`,
              now,
              childOperation,
              limitInput
            )
            .toArray()
        )
        let deleted = 0
        for (const row of rows) {
          const stored = yield* snapshot(row)
          if (yield* Result.mapError(cleanupEligible(stored, now), invalidArtifact)) {
            yield* deleteJob(stored.jobId)
            deleted++
          }
        }
        return deleted
      })
    ).pipe(Effect.tap((deleted) => (deleted === 0 ? Effect.void : sync)))

  return { cleanupFlows, cleanupDetachedChildren }
}
