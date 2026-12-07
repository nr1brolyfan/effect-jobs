/** Internal same-object production and publication. Never mix with ordinary workers. */
import { Effect, Result, Schema } from "effect"
import { JobIntegrityConflict } from "../../JobContract.js"
import { JobId } from "../../JobId.js"
import { isOwned, JobOwnership } from "../../JobLifecycle.js"
import { maximumMillis } from "../../JobPolicy.js"
import {
  JobOwnershipLost,
  JobStoreProtocolError,
  FinalizationResult,
  FinalizationReconciliation
} from "../../JobStore.js"
import { childOperation, maximumChildren, type PreparedChild } from "../flow/Plan.js"
import { reconcileUntil } from "../flow/ReconciliationWindow.js"
import { maximumResultBytes } from "../flow/Results.js"
import { attemptSql, storageTime, type SqlStorage, type Storage } from "./Storage.js"
import { snapshot, workerTransactions } from "./Store.js"
import { insertOrCompare, transactionWith } from "./Transaction.js"

// SQLite can narrow and order due candidates without decoding every job policy.
// The lifecycle codec and cleanupEligible still decide deletion authority.
export const cleanupStates = "state IN ('Completed','Dead')"
const retentionPath = (field: "_tag" | "millis") =>
  `CASE state WHEN 'Completed' THEN '$.completedRetention.${field}' ELSE '$.deadRetention.${field}' END`
const millis = `json_extract(policy, ${retentionPath("millis")})`
export const cleanupDue = `CASE WHEN json_valid(policy) THEN CASE
  WHEN json_extract(policy, ${retentionPath("_tag")}) = 'Duration'
    AND json_type(policy, ${retentionPath("millis")}) = 'integer'
    AND ${millis} BETWEEN 1 AND ${maximumMillis}
  THEN completedAt + ${millis} END END`

/** Additional application-applied DDL for an isolated, empty jobs layout. */
export const flowDdl = `
  CREATE TABLE flowRoots (
    parentJobId TEXT PRIMARY KEY NOT NULL REFERENCES jobs(jobId) ON DELETE CASCADE,
    joinPolicy TEXT NOT NULL CHECK (joinPolicy IN ('allSettled','allSucceeded')),
    phase TEXT NOT NULL CHECK (phase IN ('FanOut','WaitingChildren','Collect','JoinFailed')),
    publicationId TEXT UNIQUE,
    reconcileUntil INTEGER CHECK (reconcileUntil BETWEEN 0 AND ${maximumMillis}),
    CHECK ((phase = 'FanOut') = (publicationId IS NULL))
  ) STRICT;
  CREATE TABLE flowMembers (
    parentJobId TEXT NOT NULL REFERENCES flowRoots(parentJobId) ON DELETE CASCADE,
    childJobId TEXT NOT NULL UNIQUE REFERENCES jobs(jobId) ON DELETE RESTRICT,
    alias TEXT NOT NULL, childKey TEXT NOT NULL,
    ordinal INTEGER NOT NULL CHECK (ordinal BETWEEN 0 AND ${maximumChildren - 1}),
    resultRequired INTEGER NOT NULL CHECK (resultRequired IN (0,1)),
    outcome TEXT CHECK (outcome IN ('Completed','Dead','Isolated','Cancelled')),
    resultFormat INTEGER, resultPayload BLOB, resultProjection BLOB,
    CHECK ((resultFormat IS NULL AND resultPayload IS NULL AND resultProjection IS NULL)
      OR (resultFormat IS 1 AND resultPayload IS NOT NULL AND resultProjection IS NOT NULL
          AND length(resultPayload) > 0 AND length(resultProjection) > 0
          AND length(resultPayload) + length(resultProjection) <= ${maximumResultBytes})),
    CHECK ((outcome IS 'Completed' AND resultRequired = 1) = (resultFormat IS NOT NULL)),
    CHECK (parentJobId <> childJobId),
    PRIMARY KEY (parentJobId, alias, childKey),
    UNIQUE (parentJobId, ordinal)
  ) STRICT;
  CREATE INDEX flowMemberPages ON flowMembers(parentJobId, alias, ordinal);
  CREATE INDEX flowCleanupDue ON jobs(${cleanupDue}, jobId) WHERE ${cleanupStates};
`

const JoinPolicy = Schema.Literals(["allSettled", "allSucceeded"])
const Root = Schema.Struct({
  joinPolicy: JoinPolicy,
  phase: Schema.Literals(["FanOut", "WaitingChildren", "Collect", "JoinFailed"]),
  publicationId: Schema.String.pipe(Schema.check(Schema.isUUID(4)), Schema.NullOr)
}).pipe(
  Schema.check(
    Schema.makeFilter((row) => (row.phase === "FanOut") === (row.publicationId === null))
  )
)
export const decodeRoot = Schema.decodeUnknownResult(Root)
export const readRoot = (sql: SqlStorage, id: JobId) =>
  Result.map(
    attemptSql(() =>
      sql
        .exec(
          `SELECT j.*, r.joinPolicy, r.phase, r.publicationId FROM jobs j
          JOIN flowRoots r ON r.parentJobId=j.jobId WHERE j.jobId=?`,
          id
        )
        .toArray()
    ),
    ([row]) => row
  )
const decodeId = Schema.decodeUnknownSync(JobId)
const invalidInput = () => new JobStoreProtocolError({ reason: "invalid-input" })
const invalidArtifact = () => new JobStoreProtocolError({ reason: "invalid-artifact" })

/** Use only on the isolated layout. Domain SQL and insert/compare use the same
 * rollback authority, including when a conflict is caught inside the callback. */
export const rootTransaction = (join: typeof JoinPolicy.Type) =>
  transactionWith((sql, prepared, budget) =>
    Result.gen(function* () {
      if (
        !Schema.is(JoinPolicy)(join) ||
        prepared.producer.operation === childOperation
      ) {
        return yield* Result.fail(invalidInput())
      }
      const enqueued = yield* insertOrCompare(sql, prepared, budget)
      if (enqueued._tag === "Inserted") {
        yield* attemptSql(() =>
          sql.exec(
            "INSERT INTO flowRoots (parentJobId,joinPolicy,phase) VALUES (?,?,'FanOut')",
            enqueued.jobId,
            join
          )
        )
        return enqueued
      }
      const [row] = yield* attemptSql(() =>
        sql.exec("SELECT * FROM flowRoots WHERE parentJobId=?", enqueued.jobId).toArray()
      )
      if (row === undefined) {
        return yield* Result.fail(new JobIntegrityConflict())
      }
      const root = yield* Result.mapError(decodeRoot(row), invalidArtifact)
      return root.joinPolicy === join
        ? enqueued
        : yield* Result.fail(new JobIntegrityConflict())
    })
  )

/** Commands accept the internal bounded, codec-validated plan; no handlers or
 * asynchronous work run inside the native storage transaction. */
export const makePublication = (native: Storage, budget: number) => {
  const { sql } = native
  const { transact, sync } = workerTransactions(native)

  return Effect.fnUntraced(function* (
    claim: JobOwnership,
    plan: ReadonlyArray<PreparedChild>
  ) {
    if (
      !Schema.is(JobOwnership)(claim) ||
      plan.length > maximumChildren ||
      plan.some(
        (child) =>
          child.producer.operation !== childOperation ||
          child.producer.operationId !== claim.jobId
      )
    ) {
      return yield* invalidInput()
    }
    const ownership = { ...claim }
    const publicationId = crypto.randomUUID()
    const children = plan.map((child) => ({
      ...child,
      jobId: decodeId(crypto.randomUUID()),
      encoded: {
        ...child.encoded,
        payloadBytes: child.encoded.payloadBytes.slice(),
        semanticProjectionBytes: child.encoded.semanticProjectionBytes.slice()
      }
    }))

    const write = transact(() =>
      Result.gen(function* () {
        const row = yield* readRoot(sql, ownership.jobId)
        if (row === undefined || row.state !== "Active") {
          return yield* Result.fail(new JobOwnershipLost())
        }
        const root = yield* Result.mapError(decodeRoot(row), invalidArtifact)
        const before = yield* snapshot(row)
        const now = yield* storageTime(sql)
        if (root.phase !== "FanOut" || !isOwned(before, ownership, now)) {
          return yield* Result.fail(new JobOwnershipLost())
        }
        if (before.lifecycleVersion === Number.MAX_SAFE_INTEGER) {
          return yield* Result.fail(invalidArtifact())
        }
        for (const child of children) {
          const inserted = yield* insertOrCompare(sql, child, budget, {
            now,
            jobId: child.jobId
          }).pipe(
            Result.mapError((error) =>
              error._tag === "JobIntegrityConflict" ? invalidArtifact() : error
            )
          )
          if (inserted._tag !== "Inserted") {
            return yield* Result.fail(invalidArtifact())
          }
          yield* attemptSql(() =>
            sql.exec(
              `INSERT INTO flowMembers (parentJobId,childJobId,alias,childKey,ordinal,resultRequired)
           VALUES (?,?,?,?,?,?)`,
              ownership.jobId,
              child.jobId,
              child.alias,
              child.key,
              child.ordinal,
              Number(child.resultRequired)
            )
          )
        }
        const updated = yield* attemptSql(() =>
          sql
            .exec(
              `UPDATE jobs SET state=?, availableAt=?, updatedAt=?, lifecycleVersion=?,
           leaseToken=NULL, leaseExpiresAt=NULL, finalizationReceipt=NULL
         WHERE jobId=? AND state='Active' AND lifecycleVersion=? AND leaseToken=? AND leaseExpiresAt=? RETURNING jobId`,
              children.length === 0 ? "Pending" : "WaitingChildren",
              now,
              now,
              before.lifecycleVersion + 1,
              ownership.jobId,
              ownership.lifecycleVersion,
              ownership.leaseToken,
              ownership.leaseExpiresAt
            )
            .toArray()
        )
        if (updated.length !== 1) {
          return yield* Result.fail(new JobOwnershipLost())
        }
        const published = yield* attemptSql(() =>
          sql
            .exec(
              `UPDATE flowRoots SET phase=?, publicationId=?, reconcileUntil=? WHERE parentJobId=? AND phase='FanOut' RETURNING parentJobId`,
              children.length === 0 ? "Collect" : "WaitingChildren",
              publicationId,
              reconcileUntil(now, budget),
              ownership.jobId
            )
            .toArray()
        )
        if (published.length !== 1) {
          return yield* Result.fail(invalidArtifact())
        }
      })
    ).pipe(
      Effect.andThen(sync),
      Effect.as(FinalizationResult.Applied()),
      Effect.catchTags({
        SqliteStoreUnavailable: () => Effect.succeed(FinalizationResult.Unknown())
      })
    )

    const reconcile = transact(() =>
      Result.gen(function* () {
        const row = yield* readRoot(sql, ownership.jobId)
        if (row === undefined) {
          return FinalizationReconciliation.OwnershipLost()
        }
        const root = yield* Result.mapError(decodeRoot(row), invalidArtifact)
        if (root.publicationId === publicationId) {
          return FinalizationReconciliation.Applied()
        }
        if (root.phase !== "FanOut" || row.state !== "Active") {
          return FinalizationReconciliation.OwnershipLost()
        }
        const before = yield* snapshot(row)
        const now = yield* storageTime(sql)
        return isOwned(before, ownership, now)
          ? FinalizationReconciliation.StillOwned()
          : FinalizationReconciliation.OwnershipLost()
      })
    ).pipe(
      Effect.tap((result) => (result._tag === "Applied" ? sync : Effect.void)),
      Effect.catchTags({
        SqliteStoreUnavailable: () => Effect.succeed(FinalizationReconciliation.Unknown())
      })
    )
    return { write, reconcile }
  })
}
