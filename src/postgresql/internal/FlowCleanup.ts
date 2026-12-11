import { Effect, Result, Schema } from "effect"
import { BatchLimit, cleanupEligible } from "../../JobLifecycle.js"
import { JobStoreProtocolError } from "../../JobStore.js"
import { confirmedMaintenanceRows, observe } from "../../JobTelemetry.js"
import { maximumChildren } from "../../internal/flow/Plan.js"
import type { ApplicationAdapter } from "../PostgreSqlTransaction.js"
import type { Tables } from "../PostgreSqlSchema.js"
import { relations } from "./FlowSchema.js"
import { dbTime, snapshot } from "./Rows.js"

const Limits = Schema.Struct({
  roots: BatchLimit,
  memberships: Schema.Int.pipe(
    Schema.check(Schema.isBetween({ minimum: 0, maximum: 2048 }))
  )
})
export type CleanupLimits = typeof Limits.Type
const decodeLimits = Schema.decodeUnknownEffect(Limits, { onExcessProperty: "error" })

/** Lock roots before deleting their bounded, terminal membership sets. Each
 * application-owned foreign-key hold still applies to the actual DELETE. */
export const makeFlowCleanup = (adapter: ApplicationAdapter, mapping: Tables) => {
  const { jobs, roots, members } = relations(mapping)
  return (input: CleanupLimits) =>
    Effect.gen(function* () {
      const limits = yield* decodeLimits(input).pipe(
        Effect.mapError(() => new JobStoreProtocolError({ reason: "invalid-input" }))
      )
      const result = yield* adapter.ownedTransaction((query) =>
        Effect.gen(function* () {
          const now = yield* dbTime(query)
          const candidates = yield* query.query(
            `SELECT j.* FROM ${jobs} j JOIN ${roots} r ON r.parent_job_id=j.id
          WHERE j.state IN ('Completed','Dead') AND j.cleanup_at <= $1 AND r.phase <> 'WaitingChildren'
            AND COALESCE(r.reconcile_until,0) <= $1
         ORDER BY j.cleanup_at,j.id LIMIT $2 FOR UPDATE OF j SKIP LOCKED`,
            [now, limits.roots]
          )
          let rootsDeleted = 0
          let membershipsDeleted = 0
          for (const root of candidates) {
            const eligible = Result.flatMap(snapshot(root), (row) =>
              cleanupEligible(row, now)
            )
            if (Result.isFailure(eligible) || !eligible.success) {
              continue
            }
            const [stats] = yield* query.query(
              `SELECT count(*)::int AS total,COALESCE(bool_and(m.outcome IS NOT NULL AND m.outcome=j.state),true) AS terminal
           FROM ${members} m JOIN ${jobs} j ON j.id=m.child_job_id WHERE m.parent_job_id=$1`,
              [root.id]
            )
            const total = stats?.total
            if (
              stats?.terminal !== true ||
              typeof total !== "number" ||
              !Number.isInteger(total) ||
              total < 0 ||
              total > maximumChildren
            ) {
              return yield* new JobStoreProtocolError({ reason: "invalid-artifact" })
            }
            if (total > limits.memberships - membershipsDeleted) {
              continue
            }
            const deleted = yield* query.query(
              `DELETE FROM ${jobs} WHERE id=$1 RETURNING id`,
              [root.id]
            )
            if (deleted.length !== 1) {
              return yield* new JobStoreProtocolError({ reason: "invalid-artifact" })
            }
            rootsDeleted++
            membershipsDeleted += total
          }
          return { rootsDeleted, membershipsDeleted } as const
        })
      )
      // The maintenance counter counts job rows; cascaded memberships have
      // their own bound and remain part of the caller's result.
      yield* confirmedMaintenanceRows("cleanup", result.rootsDeleted)
      return result
    }).pipe(observe("cleanup", "committed"))
}
