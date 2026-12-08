/** Internal bounded flow runtime over one native Durable Object SQLite layout. */
import { Effect, Result, Schema } from "effect"
import type { JobPolicyIncompatible } from "../../JobContract.js"
import type { InstalledHandlers } from "../../JobFlow.js"
import { JobId } from "../../JobId.js"
import type { JobAddress } from "../../JobIdentity.js"
import { FailureCode } from "../../JobFailure.js"
import { isOwned, JobOwnership } from "../../JobLifecycle.js"
import { JobOwnershipLost, JobStoreProtocolError } from "../../JobStore.js"
import type { Options as WorkerOptions } from "../../JobWorker.js"
import { ChildName, childOperation, maximumChildren } from "../flow/Plan.js"
import {
  FlowResultReadError,
  maximumResultPage,
  ResultArtifact,
  type RawPage,
  type RawRequest
} from "../flow/Results.js"
import { makeWorker } from "../flow/Worker.js"
import type { FlowRuntime } from "../worker/Handler.js"
import { decodeRoot, makePublication } from "./Flow.js"
import { makeFlowSettlement } from "./FlowSettlement.js"
import { readyFlow } from "./FlowReadiness.js"
import { attemptSql, storageTime, type JobRow, type Storage } from "./Storage.js"
import { snapshot, workerTransactions, type SqliteStoreUnavailable } from "./Store.js"

const ordinal = Schema.Int.pipe(
  Schema.check(Schema.isBetween({ minimum: 0, maximum: maximumChildren - 1 }))
)
const decodeRequest = Schema.decodeUnknownResult(
  Schema.Struct({
    child: ChildName,
    after: Schema.Int.pipe(
      Schema.check(Schema.isBetween({ minimum: -1, maximum: maximumChildren - 1 }))
    ),
    limit: Schema.Int.pipe(
      Schema.check(Schema.isBetween({ minimum: 1, maximum: maximumResultPage }))
    )
  }),
  { onExcessProperty: "error" }
)
const decodeMember = Schema.decodeUnknownResult(
  Schema.Struct({
    childJobId: JobId,
    childKey: ChildName,
    ordinal,
    outcome: Schema.Literals(["Completed", "Dead", "Isolated", "Cancelled"]),
    lastFailureCode: FailureCode.pipe(Schema.NullOr),
    resultRequired: Schema.Literals([0, 1])
  })
)
const invalidArtifact = () => new JobStoreProtocolError({ reason: "invalid-artifact" })

const readArtifact = (row: JobRow, required: boolean) =>
  Result.gen(function* () {
    if (
      !required &&
      row.resultFormat === null &&
      row.resultPayload === null &&
      row.resultProjection === null
    ) {
      return null
    }
    const { resultPayload, resultProjection } = row
    if (
      !required ||
      !(resultPayload instanceof ArrayBuffer) ||
      !(resultProjection instanceof ArrayBuffer)
    ) {
      return yield* Result.fail(invalidArtifact())
    }
    const artifact = {
      formatVersion: row.resultFormat,
      payloadBytes: new Uint8Array(resultPayload),
      semanticProjectionBytes: new Uint8Array(resultProjection)
    }
    return Schema.is(ResultArtifact)(artifact)
      ? artifact
      : yield* Result.fail(invalidArtifact())
  })

export const makeFlowPort = (native: Storage, budget: number, parent: JobAddress) => {
  const { sql } = native
  const { transact } = workerTransactions(native)
  const settlement = makeFlowSettlement(native, budget, parent)

  // Sample ownership and persisted role inside the same read transaction as any page.
  const readPhase = (ownership: JobOwnership) =>
    Result.gen(function* () {
      if (!Schema.is(JobOwnership)(ownership)) {
        return yield* Result.fail(new JobStoreProtocolError({ reason: "invalid-input" }))
      }
      const [row] = yield* attemptSql(() =>
        sql
          .exec(
            `SELECT j.*, r.joinPolicy, r.phase, r.publicationId, m.parentJobId AS memberOf, m.outcome
       FROM jobs j LEFT JOIN flowRoots r ON r.parentJobId=j.jobId
       LEFT JOIN flowMembers m ON m.childJobId=j.jobId WHERE j.jobId=?`,
            ownership.jobId
          )
          .toArray()
      )
      if (row === undefined || row.state !== "Active") {
        return yield* Result.fail(new JobOwnershipLost())
      }
      const before = yield* snapshot(row)
      const now = yield* storageTime(sql)
      if (!isOwned(before, ownership, now)) {
        return yield* Result.fail(new JobOwnershipLost())
      }
      if (row.phase === null) {
        return row.operation === childOperation &&
          Schema.is(JobId)(row.memberOf) &&
          row.operationId === row.memberOf &&
          row.outcome === null
          ? null
          : yield* Result.fail(invalidArtifact())
      }
      if (row.operation === childOperation || row.memberOf !== null) {
        return yield* Result.fail(invalidArtifact())
      }
      const root = yield* Result.mapError(decodeRoot(row), invalidArtifact)
      return root.phase === "FanOut" || root.phase === "Collect"
        ? root.phase
        : yield* Result.fail(invalidArtifact())
    })

  const readPage = Effect.fnUntraced(function* (
    ownership: JobOwnership,
    input: RawRequest
  ) {
    const decoded = decodeRequest(input)
    if (Result.isFailure(decoded)) {
      return yield* new FlowResultReadError({ reason: "invalid-request" })
    }
    const request = decoded.success
    return yield* transact(() =>
      Result.gen(function* () {
        if ((yield* readPhase(ownership)) !== "Collect") {
          return yield* Result.fail(new JobOwnershipLost())
        }
        const { pending } = yield* attemptSql(() =>
          sql
            .exec(
              `SELECT EXISTS(SELECT 1 FROM flowMembers WHERE parentJobId=? AND outcome IS NULL) AS pending`,
              ownership.jobId
            )
            .one()
        )
        if (pending !== 0) {
          return yield* Result.fail(invalidArtifact())
        }
        const rows = yield* attemptSql(() =>
          sql
            .exec(
              `SELECT m.childJobId, m.childKey, m.ordinal, m.outcome, m.resultRequired,
                m.resultFormat, m.resultPayload, m.resultProjection,
                j.state, j.lastFailureCode, j.operation, j.operationId
         FROM flowMembers m LEFT JOIN jobs j ON j.jobId=m.childJobId
         WHERE m.parentJobId=? AND m.alias=? AND m.ordinal>?
         ORDER BY m.ordinal LIMIT ?`,
              ownership.jobId,
              request.child,
              request.after,
              request.limit + 1
            )
            .toArray()
        )
        const entries = yield* Result.all(
          rows.slice(0, request.limit).map((row) =>
            Result.gen(function* () {
              const member = yield* Result.mapError(decodeMember(row), invalidArtifact)
              if (
                row.state !== member.outcome ||
                row.operation !== childOperation ||
                row.operationId !== ownership.jobId
              ) {
                return yield* Result.fail(invalidArtifact())
              }
              const encoded = yield* readArtifact(
                row,
                member.outcome === "Completed" && member.resultRequired === 1
              )
              return {
                childJobId: member.childJobId,
                key: member.childKey,
                ordinal: member.ordinal,
                outcome: member.outcome,
                failureCode: member.lastFailureCode,
                encoded
              }
            })
          )
        )
        return { rows: entries, more: rows.length > request.limit } satisfies RawPage
      })
    ).pipe(
      Effect.mapError(
        (error) =>
          new FlowResultReadError({
            reason:
              error._tag === "JobStoreProtocolError" ? "invalid-artifact" : "unavailable"
          })
      )
    )
  })

  const runtime: FlowRuntime<
    | JobPolicyIncompatible
    | JobOwnershipLost
    | JobStoreProtocolError
    | SqliteStoreUnavailable
  > = {
    ...settlement,
    phase: (ownership: JobOwnership) => transact(() => readPhase(ownership)),
    preparePublish: makePublication(native, budget),
    readPage
  }
  return { store: settlement.store, flow: runtime }
}

/** Use only with the application-migrated flow layout; construction starts no work. */
export const makeFlowWorker = (
  native: Storage,
  budget: number,
  installed: InstalledHandlers,
  options: WorkerOptions
) =>
  readyFlow(native).pipe(
    Effect.andThen(
      makeWorker(
        (parent) => makeFlowPort(native, budget, parent),
        budget,
        installed,
        options
      )
    )
  )
