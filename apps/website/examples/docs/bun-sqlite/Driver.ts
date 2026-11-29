import { Database } from "bun:sqlite"
import { Data, Duration, Effect, Layer, Result, Schema } from "effect"
import {
  EnqueueResult,
  JobIntegrityConflict,
  JobPolicyIncompatible,
  type PreparedJob
} from "effect-jobs/JobContract"
import { JobEnqueue, JobPersistenceError } from "effect-jobs/JobEnqueue"
import { JobId } from "effect-jobs/JobId"
import * as Lifecycle from "effect-jobs/JobLifecycle"
import { EpochMillis, maximumMillis, type JobPolicy } from "effect-jobs/JobPolicy"
import * as JobStorage from "effect-jobs/JobStorage"
import * as Store from "effect-jobs/JobStore"

// #region schema
const responseBudgetMillis = 250

export const open = (path: string) => {
  const db = new Database(path, { strict: true })
  try {
    db.exec("PRAGMA busy_timeout = 1500")
    db.exec(`
      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY NOT NULL,
        operation TEXT NOT NULL, operationId TEXT NOT NULL, slot TEXT NOT NULL,
        queue TEXT NOT NULL, name TEXT NOT NULL, version INTEGER NOT NULL,
        formatVersion INTEGER NOT NULL CHECK (formatVersion = 1),
        payload BLOB NOT NULL, projection BLOB NOT NULL,
        initialAvailableAt INTEGER,
        snapshot TEXT NOT NULL,
        state TEXT GENERATED ALWAYS AS (json_extract(snapshot, '$.state')) STORED,
        availableAt INTEGER GENERATED ALWAYS AS (json_extract(snapshot, '$.availableAt')) STORED,
        leaseToken TEXT GENERATED ALWAYS AS (json_extract(snapshot, '$.leaseToken')) STORED UNIQUE,
        UNIQUE (operation, operationId, slot)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS due ON jobs(queue, availableAt, id)
        WHERE state IN ('Pending', 'RetryScheduled');
    `)
    return db
  } catch (error) {
    db.close()
    throw error
  }
}
// #endregion schema

class WriteFailed extends Data.TaggedError("SqliteWriteFailed")<{
  readonly commitKnowledge: "NotCommitted" | "Unknown"
}> {}

const notCommitted = () => new WriteFailed({ commitKnowledge: "NotCommitted" })
const unknownWrite = () => new WriteFailed({ commitKnowledge: "Unknown" })

// #region transaction
const write = <A, E>(db: Database, body: () => Result.Result<A, E>) =>
  Effect.suspend((): Effect.Effect<A, E | WriteFailed> => {
    if (db.inTransaction) {
      return Effect.fail(notCommitted())
    }
    let began = false
    try {
      db.exec("BEGIN IMMEDIATE")
      began = true
      const result = body()
      db.exec(Result.isSuccess(result) ? "COMMIT" : "ROLLBACK")
      return Effect.fromResult(result)
    } catch {
      if (!began) {
        return Effect.fail(notCommitted())
      }
      try {
        if (db.inTransaction) {
          db.exec("ROLLBACK")
          return Effect.fail(notCommitted())
        }
      } catch {
        return Effect.fail(unknownWrite())
      }
      return Effect.fail(unknownWrite())
    }
  })
// #endregion transaction

const invalidArtifact = () =>
  new Store.JobStoreProtocolError({ reason: "invalid-artifact" })
const invalidInput = () => new Store.JobStoreProtocolError({ reason: "invalid-input" })

// #region time
const storageTime = (db: Database) =>
  Result.mapError(
    Schema.decodeUnknownResult(EpochMillis)(
      db
        .query<{ now: number }, []>(
          "SELECT CAST(round(unixepoch('subsec') * 1000) AS INTEGER) AS now"
        )
        .get()?.now
    ),
    invalidArtifact
  )

const admit = (policy: JobPolicy, now: number) => {
  const reserveMillis = policy.leaseDurationMillis - policy.attemptTimeoutMillis
  if (reserveMillis < responseBudgetMillis) {
    return Result.fail(
      new JobPolicyIncompatible({ reserveMillis, requiredMillis: responseBudgetMillis })
    )
  }
  return policy.leaseDurationMillis <= maximumMillis - now
    ? Result.succeed(undefined)
    : Result.fail(new JobPolicyIncompatible())
}
// #endregion time

const snapshotJson = Schema.fromJsonString(Lifecycle.JobSnapshot)
const readSnapshot = (raw: string) =>
  Result.mapError(Schema.decodeResult(snapshotJson)(raw), invalidArtifact)
const encodeSnapshot = Schema.encodeSync(snapshotJson)
const decodeId = Schema.decodeSync(JobId)

// #region insert
const insertOrCompare = (db: Database, job: PreparedJob) =>
  Result.gen(function* () {
    const { producer, catalog, encoded } = job
    const existing = db
      .query<
        { id: string; name: string; version: number; equalProjection: number },
        [Uint8Array, string, string, string]
      >(`
      SELECT id, name, version, projection = ? AS equalProjection
      FROM jobs WHERE operation = ? AND operationId = ? AND slot = ?
    `)
      .get(
        encoded.semanticProjectionBytes,
        producer.operation,
        producer.operationId,
        producer.slot
      )
    if (existing !== null) {
      if (
        existing.name !== catalog.name ||
        existing.version !== catalog.version ||
        existing.equalProjection !== 1
      ) {
        return yield* Result.fail(new JobIntegrityConflict())
      }
      return EnqueueResult.AlreadyPresent({ jobId: decodeId(existing.id) })
    }

    const now = yield* storageTime(db)
    yield* admit(job.policy, now)
    const jobId = decodeId(crypto.randomUUID())
    db.query(`
      INSERT INTO jobs (id, operation, operationId, slot, queue, name, version,
        formatVersion, payload, projection, initialAvailableAt, snapshot)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      jobId,
      producer.operation,
      producer.operationId,
      producer.slot,
      catalog.queue,
      catalog.name,
      catalog.version,
      encoded.formatVersion,
      encoded.payloadBytes,
      encoded.semanticProjectionBytes,
      job.availableAt ?? null,
      encodeSnapshot({
        jobId,
        policy: job.policy,
        state: "Pending",
        availableAt: job.availableAt ?? now,
        createdAt: now,
        updatedAt: now,
        finalizedAttempts: 0,
        stalledCount: 0,
        lifecycleVersion: 0,
        leaseToken: null,
        leaseExpiresAt: null,
        completedAt: null,
        lastFailureCode: null
      })
    )
    return EnqueueResult.Inserted({ jobId })
  })
// #endregion insert

// #region producer
export const producerLayer = (db: Database) =>
  Layer.succeed(JobEnqueue, {
    enqueue: () =>
      Effect.fail(
        new JobPersistenceError({
          reason: "unqualified-storage",
          commitKnowledge: "NotCommitted"
        })
      ),
    enqueueStandalone: (prepare) =>
      Effect.gen(function* () {
        if (db.inTransaction) {
          return yield* new JobPersistenceError({
            reason: "active-transaction",
            commitKnowledge: "NotCommitted"
          })
        }
        const job = yield* prepare
        return yield* write(db, () => insertOrCompare(db, job)).pipe(
          Effect.catchTags({
            SqliteWriteFailed: ({ commitKnowledge }) =>
              Effect.fail(
                new JobPersistenceError({ reason: "storage-failure", commitKnowledge })
              ),
            JobStoreProtocolError: () =>
              Effect.fail(
                new JobPersistenceError({
                  reason: "storage-failure",
                  commitKnowledge: "NotCommitted"
                })
              )
          })
        )
      })
  })
// #endregion producer

interface ClaimRow {
  readonly id: string
  readonly queue: string
  readonly name: string
  readonly version: number
  readonly operation: string
  readonly operationId: string
  readonly slot: string
  readonly formatVersion: number
  readonly payload: Uint8Array
  readonly projection: Uint8Array
  readonly initialAvailableAt: number | null
  readonly snapshot: string
}

// #region selection
const selectDue = (db: Database, request: Store.ClaimRequest, now: number) =>
  db
    .query<ClaimRow, [string, number, string]>(`
    SELECT j.* FROM jobs AS j
    WHERE j.queue = ? AND j.availableAt <= ?
      AND j.state IN ('Pending', 'RetryScheduled')
      AND EXISTS (
        SELECT 1 FROM json_each(?) AS supported
        WHERE json_extract(supported.value, '$.name') = j.name
          AND json_extract(supported.value, '$.version') = j.version
      )
    ORDER BY j.availableAt, j.id LIMIT 1
  `)
    .get(request.queue, now, JSON.stringify(request.supportedCatalog))
// #endregion selection

// #region claim
export const claim =
  (db: Database): Store.JobStoreService<WriteFailed>["claim"] =>
  (input) =>
    Effect.gen(function* () {
      const request = yield* Effect.fromResult(Store.validateClaimRequest(input))
      const started = performance.now()
      const result = yield* write(db, () =>
        Result.gen(function* () {
          const now = yield* storageTime(db)
          const row = selectDue(db, request, now)
          if (row === null) {
            return Store.ClaimResult.Empty()
          }
          const before = yield* readSnapshot(row.snapshot)
          if (before.jobId !== row.id) {
            return yield* Result.fail(invalidArtifact())
          }
          yield* admit(before.policy, now)
          const after = yield* Result.mapError(
            Lifecycle.claim(before, request.leaseToken, now, responseBudgetMillis),
            invalidArtifact
          )
          const ownership = yield* Result.mapError(
            Lifecycle.ownershipOf(after),
            invalidArtifact
          )
          db.query("UPDATE jobs SET snapshot = ? WHERE id = ?").run(
            encodeSnapshot(after),
            row.id
          )
          return Store.ClaimResult.Claimed({
            claim: { ownership, snapshot: after, prepared: preparedFrom(row, before) }
          })
        })
      ).pipe(
        Effect.catchTag("SqliteWriteFailed", (error) =>
          error.commitKnowledge === "Unknown"
            ? Effect.succeed(Store.ClaimResult.Unknown())
            : Effect.fail(error)
        )
      )
      if (result._tag !== "Claimed") {
        return result
      }
      const snapshot = result.claim.snapshot
      const elapsed = Math.ceil(performance.now() - started) + 1
      return Lifecycle.usableLease(
        snapshot,
        snapshot.updatedAt + elapsed,
        responseBudgetMillis
      )
        ? result
        : Store.ClaimResult.Unknown()
    })
// #endregion claim

const preparedFrom = (row: ClaimRow, before: Lifecycle.JobSnapshot) => ({
  catalog: { queue: row.queue, name: row.name, version: row.version },
  producer: { operation: row.operation, operationId: row.operationId, slot: row.slot },
  policy: before.policy,
  ...(row.initialAvailableAt === null ? {} : { availableAt: row.initialAvailableAt }),
  encoded: {
    formatVersion: row.formatVersion,
    payloadBytes: row.payload,
    semanticProjectionBytes: row.projection
  }
})

// #region release
export const release =
  (db: Database): Store.JobStoreService<WriteFailed>["release"] =>
  (input, phase) =>
    Effect.gen(function* () {
      const owner = yield* Effect.fromResult(
        Result.mapError(
          Schema.decodeResult(Lifecycle.JobOwnership)(input, {
            onExcessProperty: "error"
          }),
          invalidInput
        )
      )
      if (phase !== "BeforeExecution") {
        return yield* invalidInput()
      }
      return yield* write(db, () =>
        Result.gen(function* () {
          const now = yield* storageTime(db)
          const row = db
            .query<{ snapshot: string }, [string]>(
              "SELECT snapshot FROM jobs WHERE id = ?"
            )
            .get(owner.jobId)
          if (row === null) {
            return yield* Result.fail(new Store.JobOwnershipLost())
          }
          const before = yield* readSnapshot(row.snapshot)
          const after = yield* Result.mapError(
            Lifecycle.release(before, owner, now, phase),
            (error) =>
              error.reason === "ownership-lost"
                ? new Store.JobOwnershipLost()
                : invalidArtifact()
          )
          const result = db
            .query(`
        UPDATE jobs SET snapshot = ? WHERE id = ? AND state = 'Active'
          AND leaseToken = ? AND json_extract(snapshot, '$.lifecycleVersion') = ?
          AND json_extract(snapshot, '$.leaseExpiresAt') = ?
          AND json_extract(snapshot, '$.leaseExpiresAt') > ?
      `)
            .run(
              encodeSnapshot(after),
              owner.jobId,
              owner.leaseToken,
              owner.lifecycleVersion,
              owner.leaseExpiresAt,
              now
            )
          if (result.changes !== 1) {
            return yield* Result.fail(new Store.JobOwnershipLost())
          }
          return Store.FinalizationResult.Applied()
        })
      ).pipe(
        Effect.catchTag("SqliteWriteFailed", (error) =>
          error.commitKnowledge === "Unknown"
            ? Effect.succeed(Store.FinalizationResult.Unknown())
            : Effect.fail(error)
        )
      )
    })
// #endregion release

// #region install
export const workerStorage = <E, R>(store: Store.JobStoreService<E, R>) =>
  JobStorage.layer({
    store,
    operationResponseBudget: Duration.millis(responseBudgetMillis)
  })
// #endregion install
