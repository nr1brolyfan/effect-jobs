/** Same-object child settlement. No scheduling or user Effects run while the store writes. */
import { Result, Schema } from "effect"
import { define } from "../../FailureCode.js"
import type { EncodedJobPayload } from "../../JobContract.js"
import { JobId } from "../../JobId.js"
import type { JobAddress } from "../../JobIdentity.js"
import type { JobSnapshot } from "../../JobLifecycle.js"
import { JobStoreProtocolError } from "../../JobStore.js"
import { childOperation } from "../flow/Plan.js"
import { reconcileUntil } from "../flow/ReconciliationWindow.js"
import { decodeRoot, readRoot } from "./Flow.js"
import { attemptSql, type Storage } from "./Storage.js"
import { makeStoreWithFinalization, snapshot } from "./Store.js"

const codes = define({ childFailed: "flow_child_failed" })
const invalidArtifact = () => new JobStoreProtocolError({ reason: "invalid-artifact" })
const invalidInput = () => new JobStoreProtocolError({ reason: "invalid-input" })
const Terminal = Schema.Literals(["Completed", "Dead", "Isolated", "Cancelled"])
const terminal = Schema.is(Terminal)
const decodeLink = Schema.decodeUnknownResult(
  Schema.Struct({
    parentJobId: JobId,
    resultRequired: Schema.Literals([0, 1]),
    outcome: Terminal.pipe(Schema.NullOr),
    sameResult: Schema.Literals([0, 1])
  })
)

/** Use this port instead of the ordinary SQLite store on the isolated flow layout. */
export const makeFlowSettlement = (
  native: Storage,
  budget: number,
  parent?: JobAddress
) => {
  const { sql } = native
  const memberOf = (id: JobId, expected: EncodedJobPayload | undefined) =>
    Result.gen(function* () {
      const [row] = yield* attemptSql(() =>
        sql
          .exec(
            `SELECT j.operation, j.operationId, m.parentJobId, m.resultRequired, m.outcome,
         (m.resultFormat IS ? AND m.resultPayload IS ? AND m.resultProjection IS ?) AS sameResult
       FROM jobs j LEFT JOIN flowMembers m ON m.childJobId=j.jobId WHERE j.jobId=?`,
            expected?.formatVersion ?? null,
            expected?.payloadBytes ?? null,
            expected?.semanticProjectionBytes ?? null,
            id
          )
          .toArray()
      )
      if (
        row === undefined ||
        (row.operation === childOperation) !== (row.parentJobId !== null)
      ) {
        return yield* Result.fail(invalidArtifact())
      }
      if (row.parentJobId === null) {
        return undefined
      }
      const link = yield* Result.mapError(decodeLink(row), invalidArtifact)
      return row.operationId === link.parentJobId
        ? link
        : yield* Result.fail(invalidArtifact())
    })

  const settle = (
    before: JobSnapshot,
    after: JobSnapshot,
    now: number,
    result: EncodedJobPayload | undefined
  ) =>
    Result.gen(function* () {
      const link = yield* memberOf(before.jobId, undefined)
      if (link === undefined) {
        return result === undefined ? undefined : yield* Result.fail(invalidInput())
      }
      if (link.outcome !== null || link.sameResult !== 1) {
        return yield* Result.fail(invalidArtifact())
      }
      const needsResult = after.state === "Completed" && link.resultRequired === 1
      if (needsResult !== (result !== undefined)) {
        return yield* Result.fail(invalidInput())
      }
      if (!terminal(after.state)) {
        return
      }
      const parent = yield* readRoot(sql, link.parentJobId)
      if (parent?.state !== "WaitingChildren") {
        return yield* Result.fail(invalidArtifact())
      }
      const root = yield* Result.mapError(decodeRoot(parent), invalidArtifact)
      if (root.phase !== "WaitingChildren") {
        return yield* Result.fail(invalidArtifact())
      }
      const parked = yield* snapshot({ ...parent, state: "Pending" })
      const edge = yield* attemptSql(() =>
        sql
          .exec(
            `UPDATE flowMembers SET outcome=?, resultFormat=?, resultPayload=?, resultProjection=?
         WHERE parentJobId=? AND childJobId=? AND outcome IS NULL RETURNING childJobId`,
            after.state,
            result?.formatVersion ?? null,
            result?.payloadBytes ?? null,
            result?.semanticProjectionBytes ?? null,
            link.parentJobId,
            before.jobId
          )
          .toArray()
      )
      if (edge.length !== 1) {
        return yield* Result.fail(invalidArtifact())
      }
      yield* attemptSql(() =>
        sql.exec(
          `UPDATE flowRoots SET reconcileUntil=MAX(COALESCE(reconcileUntil,0),?) WHERE parentJobId=?`,
          reconcileUntil(now, budget),
          link.parentJobId
        )
      )
      const join = yield* attemptSql(() =>
        sql
          .exec(
            `SELECT EXISTS(SELECT 1 FROM flowMembers WHERE parentJobId=? AND outcome IS NULL) AS pending,
           EXISTS(SELECT 1 FROM flowMembers WHERE parentJobId=? AND outcome <> 'Completed') AS failed`,
            link.parentJobId,
            link.parentJobId
          )
          .one()
      )
      if (join.pending === 1) {
        return
      }
      if (parked.lifecycleVersion === Number.MAX_SAFE_INTEGER) {
        return yield* Result.fail(invalidArtifact())
      }
      const failed = root.joinPolicy === "allSucceeded" && join.failed === 1
      const job = yield* attemptSql(() =>
        sql
          .exec(
            `UPDATE jobs SET state=?, availableAt=?, updatedAt=?, completedAt=?, lastFailureCode=?,
           lifecycleVersion=?, finalizationReceipt=NULL
         WHERE jobId=? AND state='WaitingChildren' AND lifecycleVersion=? RETURNING jobId`,
            failed ? "Dead" : "Pending",
            now,
            now,
            failed ? now : null,
            failed ? codes.childFailed : parked.lastFailureCode,
            parked.lifecycleVersion + 1,
            link.parentJobId,
            parked.lifecycleVersion
          )
          .toArray()
      )
      const flow = yield* attemptSql(() =>
        sql
          .exec(
            `UPDATE flowRoots SET phase=? WHERE parentJobId=? AND phase='WaitingChildren' RETURNING parentJobId`,
            failed ? "JoinFailed" : "Collect",
            link.parentJobId
          )
          .toArray()
      )
      if (job.length !== 1 || flow.length !== 1) {
        return yield* Result.fail(invalidArtifact())
      }
    })

  const matches = (row: JobSnapshot, result: EncodedJobPayload | undefined) =>
    Result.gen(function* () {
      const link = yield* memberOf(row.jobId, result)
      if (link === undefined) {
        return result === undefined
      }
      return (
        link.outcome === (terminal(row.state) ? row.state : null) && link.sameResult === 1
      )
    })

  return makeStoreWithFinalization(native, budget, {
    candidates: `EXISTS (SELECT 1 FROM flowRoots r WHERE r.parentJobId=j.jobId)
      OR EXISTS (SELECT 1 FROM flowMembers m WHERE m.childJobId=j.jobId)`,
    ...(parent === undefined
      ? {}
      : {
          claimScope: {
            predicate: `AND (
          (j.queue=? AND j.name=? AND j.version=?
            AND EXISTS (SELECT 1 FROM flowRoots r WHERE r.parentJobId=j.jobId))
          OR (j.operation=? AND EXISTS (
            SELECT 1 FROM flowMembers m JOIN jobs p ON p.jobId=m.parentJobId
            WHERE m.childJobId=j.jobId AND m.outcome IS NULL AND j.operationId=p.jobId
              AND p.queue=? AND p.name=? AND p.version=?)))`,
            params: [
              parent.queue,
              parent.name,
              parent.version,
              childOperation,
              parent.queue,
              parent.name,
              parent.version
            ]
          }
        }),
    settle,
    matches
  })
}
