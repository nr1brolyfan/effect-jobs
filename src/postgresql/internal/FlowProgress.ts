import { Effect, Option, Schema } from "effect"
import type { ChildDefinitions, FlowDefinition } from "../../JobFlow.js"
import { JobId } from "../../JobId.js"
import { childOperation, maximumChildren } from "../../internal/flow/Plan.js"
import { FlowProgressReadError, readProgress } from "../../internal/flow/Progress.js"
import type { ApplicationAdapter } from "../PostgreSqlTransaction.js"
import { matchesChildIdentity, type relations } from "./FlowSchema.js"

export const makeFlowProgress = (
  adapter: ApplicationAdapter,
  tables: ReturnType<typeof relations>
) =>
  Effect.fnUntraced(function* <S extends Schema.Top, C extends ChildDefinitions>(
    flow: FlowDefinition<S, string, number, C>,
    id: JobId
  ) {
    if (!Schema.is(JobId)(id)) {
      return yield* new FlowProgressReadError({ reason: "invalid-request" })
    }
    // Generated IDs cannot contain NUL; PostgreSQL cannot bind it as text.
    if (id.includes("\0")) {
      return Option.none()
    }
    const rows = yield* adapter
      .ownedTransaction((query) =>
        // One statement snapshot, no locks, payloads, result artifacts or receipts.
        query.query(
          `SELECT jsonb_build_object('phase', r.phase, 'state', p.state,
                   'availableAt', p.available_at, 'updatedAt', p.updated_at) AS root,
                 CASE WHEN m.child_job_id IS NOT NULL THEN jsonb_build_object(
                   'alias', m.alias, 'key', m.child_key, 'ordinal', m.ordinal,
                   'name', j.kind, 'version', j.version, 'queue', j.queue,
                   'operation', j.operation, 'operationId', j.operation_id,
                   'state', j.state, 'outcome', m.outcome, 'availableAt', j.available_at,
                   'finalizedAttempts', j.attempts_made, 'failureCode', j.last_failure_code,
                    'resultRequired', m.result_required::integer) END AS child,
                 CASE WHEN m.child_job_id IS NOT NULL
                   THEN (${matchesChildIdentity}) IS TRUE END AS member_identity_ok
           FROM ${tables.roots} r JOIN ${tables.jobs} p ON p.id=r.parent_job_id
           LEFT JOIN ${tables.members} m ON m.parent_job_id=p.id
           LEFT JOIN ${tables.jobs} j ON j.id=m.child_job_id
           WHERE p.id=$1 AND p.kind=$2 AND p.version=$3 AND r.join_policy=$4
             AND p.operation<>$5
             AND NOT EXISTS (SELECT 1 FROM ${tables.members} own WHERE own.child_job_id=p.id)
           ORDER BY m.ordinal LIMIT $6`,
          [id, flow.name, flow.version, flow.join, childOperation, maximumChildren + 1]
        )
      )
      .pipe(Effect.mapError(() => new FlowProgressReadError({ reason: "unavailable" })))
    if (rows.some((row) => row.member_identity_ok === false)) {
      return yield* new FlowProgressReadError({ reason: "invalid-artifact" })
    }
    return yield* Effect.fromResult(readProgress(rows, id, flow.children, flow.join))
  })
