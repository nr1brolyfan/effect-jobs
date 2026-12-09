import { Effect, Option, Result, Schema } from "effect"
import type { ChildDefinitions, FlowDefinition } from "../../JobFlow.js"
import { JobId } from "../../JobId.js"
import { childOperation, maximumChildren } from "../flow/Plan.js"
import { FlowProgressReadError, readProgress } from "../flow/Progress.js"
import { attemptSql, type SqlStorage } from "./Storage.js"

const Json = Schema.fromJsonString(Schema.Unknown)
const decodeRows = Schema.decodeUnknownResult(
  Schema.Array(
    Schema.Struct({
      root: Json,
      child: Json.pipe(Schema.NullOr)
    })
  )
)

export const makeFlowProgress = (sql: SqlStorage) =>
  Effect.fnUntraced(function* <S extends Schema.Top, C extends ChildDefinitions>(
    flow: FlowDefinition<S, string, number, C>,
    id: JobId
  ) {
    if (!Schema.is(JobId)(id)) {
      return yield* new FlowProgressReadError({ reason: "invalid-request" })
    }
    if (id.includes("\0")) {
      return Option.none()
    }
    return yield* Effect.fromResult(
      Result.gen(function* () {
        // One local SQLite statement; no sync barrier, lease or write authority.
        const raw = yield* attemptSql(() =>
          sql
            .exec(
              `SELECT json_object('phase', r.phase, 'state', p.state,
                    'availableAt', p.availableAt, 'updatedAt', p.updatedAt) AS root,
                  CASE WHEN m.childJobId IS NOT NULL THEN json_object(
                    'alias', m.alias, 'key', m.childKey, 'ordinal', m.ordinal,
                    'name', j.name, 'version', j.version, 'queue', j.queue,
                    'operation', j.operation, 'operationId', j.operationId,
                    'state', j.state, 'outcome', m.outcome, 'availableAt', j.availableAt,
                    'finalizedAttempts', j.finalizedAttempts, 'failureCode', j.lastFailureCode,
                    'resultRequired', m.resultRequired) END AS child
           FROM flowRoots r JOIN jobs p ON p.jobId=r.parentJobId
           LEFT JOIN flowMembers m ON m.parentJobId=p.jobId
           LEFT JOIN jobs j ON j.jobId=m.childJobId
           WHERE p.jobId=? AND p.name=? AND p.version=? AND r.joinPolicy=? AND p.operation<>?
             AND NOT EXISTS (SELECT 1 FROM flowMembers own WHERE own.childJobId=p.jobId)
           ORDER BY m.ordinal LIMIT ?`,
              id,
              flow.name,
              flow.version,
              flow.join,
              childOperation,
              maximumChildren + 1
            )
            .toArray()
        ).pipe(
          Result.mapError(() => new FlowProgressReadError({ reason: "unavailable" }))
        )
        const rows = yield* decodeRows(raw).pipe(
          Result.mapError(() => new FlowProgressReadError({ reason: "invalid-artifact" }))
        )
        return yield* readProgress(rows, id, flow.children, flow.join)
      })
    )
  })
