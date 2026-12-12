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
import { JobName, JobVersion, QueueName } from "effect-jobs/JobIdentity"
import * as Lifecycle from "effect-jobs/JobLifecycle"
import { EpochMillis, maximumMillis, type JobPolicy } from "effect-jobs/JobPolicy"
import * as JobStorage from "effect-jobs/JobStorage"
import * as Store from "effect-jobs/JobStore"

// #region schema
const responseBudgetMillis = 250

const schema = `
      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY NOT NULL,
        operation TEXT NOT NULL, operationId TEXT NOT NULL, slot TEXT NOT NULL,
        queue TEXT NOT NULL, name TEXT NOT NULL, version INTEGER NOT NULL,
        formatVersion INTEGER NOT NULL CHECK (formatVersion = 1),
        payload BLOB NOT NULL, projection BLOB NOT NULL,
        initialAvailableAt INTEGER,
        snapshot TEXT NOT NULL CHECK (json_extract(snapshot, '$.jobId') IS id),
        receipt TEXT,
        state TEXT GENERATED ALWAYS AS (json_extract(snapshot, '$.state')) STORED,
        availableAt INTEGER GENERATED ALWAYS AS (json_extract(snapshot, '$.availableAt')) STORED,
        leaseToken TEXT GENERATED ALWAYS AS (json_extract(snapshot, '$.leaseToken')) STORED UNIQUE,
        expires INTEGER GENERATED ALWAYS AS (json_extract(snapshot, '$.leaseExpiresAt')) STORED,
        UNIQUE (operation, operationId, slot)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS due ON jobs(queue, availableAt, id)
        WHERE state IN ('Pending', 'RetryScheduled');
      CREATE INDEX IF NOT EXISTS expired ON jobs(queue, expires, id) WHERE state = 'Active';
    `
// #endregion schema

export const database = (path: string) =>
  Effect.gen(function* () {
    const db = yield* Effect.acquireRelease(
      Effect.try({
        try: () => new Database(path, { strict: true }),
        catch: () => new NativeSqlError()
      }),
      (connection) => Effect.sync(() => connection.close())
    )
    yield* Effect.try({
      try: () => {
        db.exec("PRAGMA busy_timeout = 1500")
        db.exec(schema)
      },
      catch: () => new NativeSqlError()
    })
    return db
  })

class WriteFailed extends Data.TaggedError("SqliteWriteFailed")<{
  readonly commitKnowledge: "NotCommitted" | "Unknown"
}> {}

const notCommitted = () => new WriteFailed({ commitKnowledge: "NotCommitted" })
const unknownWrite = () => new WriteFailed({ commitKnowledge: "Unknown" })

class NativeSqlError extends Data.TaggedError("NativeSqlError")<{}> {}

// The native callback returns a plain value. Only synchronous SQL and pure plans
// participate. A typed rejection throws a private marker to force rollback.
// #region transaction
const write = <A, E>(db: Database, body: () => Result.Result<A, E>) =>
  Effect.gen(function* () {
    let entered = false
    let readyToCommit = false
    let rejection: { readonly error: E } | undefined
    return yield* Effect.try({
      try: () => {
        if (db.inTransaction) {
          throw notCommitted()
        }
        return db
          .transaction(() => {
            entered = true
            const value = body()
            if (Result.isFailure(value)) {
              rejection = { error: value.failure }
              throw rejection
            }
            readyToCommit = true
            return value.success
          })
          .immediate()
      },
      catch: () => {
        if (!entered) {
          return notCommitted()
        }
        // Bun rolls back on throw. If the callback returned, COMMIT can
        // already have run. An open transaction also leaves us uncertain.
        if (readyToCommit || db.inTransaction) {
          return unknownWrite()
        }
        return rejection === undefined ? notCommitted() : rejection.error
      }
    })
  }).pipe(Effect.uninterruptible)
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
const decodeExisting = Schema.decodeUnknownResult(
  Schema.Struct({
    id: JobId,
    name: JobName,
    version: JobVersion,
    equalProjection: Schema.Literals([0, 1])
  })
)

// #region insert
const insertOrCompare = (db: Database, job: PreparedJob) =>
  Result.gen(function* () {
    const { producer, catalog, encoded } = job
    const row = db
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
    if (row !== null) {
      const existing = yield* Result.mapError(decodeExisting(row), invalidArtifact)
      if (
        existing.name !== catalog.name ||
        existing.version !== catalog.version ||
        existing.equalProjection !== 1
      ) {
        return yield* Result.fail(new JobIntegrityConflict())
      }
      return EnqueueResult.AlreadyPresent({ jobId: existing.id })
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
            SqliteWriteFailed: (error) =>
              Effect.fail(
                new JobPersistenceError({
                  reason: "storage-failure",
                  commitKnowledge: error.commitKnowledge
                })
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
          db.query("UPDATE jobs SET snapshot = ?, receipt = NULL WHERE id = ?").run(
            encodeSnapshot(after),
            row.id
          )
          return Store.ClaimResult.Claimed({
            claim: { ownership, snapshot: after, prepared: preparedFrom(row, before) }
          })
        })
      ).pipe(
        Effect.catchTags({
          SqliteWriteFailed: (error) =>
            error.commitKnowledge === "Unknown"
              ? Effect.succeed(Store.ClaimResult.Unknown())
              : Effect.fail(error)
        })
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
        Effect.catchTags({
          SqliteWriteFailed: (error) =>
            error.commitKnowledge === "Unknown"
              ? Effect.succeed(Store.FinalizationResult.Unknown())
              : Effect.fail(error)
        })
      )
    })
// #endregion release

type Port = Store.JobStoreService<WriteFailed>
const reconcileClaim =
  (db: Database): Port["reconcileClaim"] =>
  (token) =>
    Effect.gen(function* () {
      if (!Schema.is(Lifecycle.LeaseToken)(token)) {
        return yield* invalidInput()
      }
      const start = performance.now()
      const found = yield* write(db, () =>
        Result.gen(function* () {
          const now = yield* storageTime(db)
          const row = db
            .query<ClaimRow, [string]>("SELECT * FROM jobs WHERE leaseToken = ?")
            .get(token)
          if (!row) {
            return null
          }
          const snapshot = yield* readSnapshot(row.snapshot)
          const ownership = yield* Result.mapError(
            Lifecycle.ownershipOf(snapshot),
            invalidArtifact
          )
          return {
            now,
            claim: { ownership, snapshot, prepared: preparedFrom(row, snapshot) }
          }
        })
      )
      if (found === null) {
        return Store.ClaimReconciliation.NotOwned()
      }
      const elapsed = Math.ceil(performance.now() - start) + 1
      return Lifecycle.usableLease(
        found.claim.snapshot,
        found.now + elapsed,
        responseBudgetMillis
      )
        ? Store.ClaimReconciliation.Owned({ claim: found.claim })
        : Store.ClaimReconciliation.InsufficientLease({
            ownership: found.claim.ownership
          })
    })

const Request = Schema.Struct({
  ownership: Lifecycle.JobOwnership,
  before: Lifecycle.JobSnapshot,
  finalization: Lifecycle.JobFinalization
})
const decodeRequest = Schema.decodeUnknownResult(Request, { onExcessProperty: "error" })
const receiptJson = Schema.fromJsonString(Request)
const encodeReceipt = Schema.encodeSync(receiptJson)
const decodeReceipt = Schema.decodeUnknownResult(receiptJson, {
  onExcessProperty: "error"
})
const sameRequest = Schema.toEquivalence(Request)
const sameSnapshot = Schema.toEquivalence(Lifecycle.JobSnapshot)
const sameOwner = Schema.toEquivalence(Lifecycle.JobOwnership)
const validate = (input: Store.FinalizationRequest) =>
  Result.gen(function* () {
    const command = yield* Result.mapError(decodeRequest(input), invalidInput)
    const owner = yield* Result.mapError(
      Lifecycle.ownershipOf(command.before),
      invalidInput
    )
    if (!sameOwner(owner, command.ownership)) {
      return yield* Result.fail(invalidInput())
    }
    return command
  })
const read = (db: Database, id: JobId) =>
  db
    .query<{ snapshot: string; receipt: string | null }, [string]>(
      "SELECT snapshot, receipt FROM jobs WHERE id = ?"
    )
    .get(id)

// #region finalize
const finalize =
  (db: Database): Port["finalize"] =>
  (input) =>
    write(db, () =>
      Result.gen(function* () {
        const command = yield* validate(input)
        const now = yield* storageTime(db)
        const row = read(db, command.ownership.jobId)
        if (!row || !sameSnapshot(yield* readSnapshot(row.snapshot), command.before)) {
          return yield* Result.fail(new Store.JobOwnershipLost())
        }
        const next = yield* Result.mapError(
          Lifecycle.finalize(
            command.before,
            command.ownership,
            command.finalization,
            now
          ),
          (error) =>
            error.reason === "ownership-lost"
              ? new Store.JobOwnershipLost()
              : invalidInput()
        )
        db.query("UPDATE jobs SET snapshot = ?, receipt = ? WHERE id = ?").run(
          encodeSnapshot(next),
          encodeReceipt(command),
          next.jobId
        )
        return Store.FinalizationResult.Applied()
      })
    ).pipe(
      Effect.catchTags({
        SqliteWriteFailed: (error) =>
          error.commitKnowledge === "Unknown"
            ? Effect.succeed(Store.FinalizationResult.Unknown())
            : Effect.fail(error)
      })
    )
// #endregion finalize

// #region inspect
const reconcileFinalization =
  (db: Database): Port["reconcileFinalization"] =>
  (input) =>
    write(db, () =>
      Result.gen(function* () {
        const command = yield* validate(input)
        const now = yield* storageTime(db)
        const row = read(db, command.ownership.jobId)
        if (!row) {
          return Store.FinalizationReconciliation.OwnershipLost()
        }
        const current = yield* readSnapshot(row.snapshot)
        if (
          sameSnapshot(current, command.before) &&
          Lifecycle.isOwned(current, command.ownership, now)
        ) {
          return Store.FinalizationReconciliation.StillOwned()
        }
        const expected = Lifecycle.finalize(
          command.before,
          command.ownership,
          command.finalization,
          current.updatedAt
        )
        if (Result.isFailure(expected) || !sameSnapshot(current, expected.success)) {
          return Store.FinalizationReconciliation.OwnershipLost()
        }
        if (row.receipt === null) {
          return Store.FinalizationReconciliation.Unknown()
        }
        const receipt = yield* Result.mapError(
          decodeReceipt(row.receipt),
          invalidArtifact
        )
        return sameRequest(receipt, command)
          ? Store.FinalizationReconciliation.Applied()
          : Store.FinalizationReconciliation.OwnershipLost()
      })
    )
// #endregion inspect

// #region recover
const recoverExpired =
  (db: Database): Port["recoverExpired"] =>
  (queue, limit) =>
    write(db, () =>
      Result.gen(function* () {
        if (!Schema.is(QueueName)(queue) || !Schema.is(Lifecycle.BatchLimit)(limit)) {
          return yield* Result.fail(invalidInput())
        }
        const now = yield* storageTime(db)
        const rows = db
          .query<{ snapshot: string }, [string, number, number]>(`
      SELECT snapshot FROM jobs WHERE queue = ? AND state = 'Active' AND expires <= ?
      ORDER BY expires, id LIMIT ?
    `)
          .all(queue, now, limit)
        const update = db.query(
          "UPDATE jobs SET snapshot = ?, receipt = NULL WHERE id = ?"
        )
        for (const row of rows) {
          const before = yield* readSnapshot(row.snapshot)
          const next = yield* Result.mapError(
            Lifecycle.recoverExpired(before, now),
            invalidArtifact
          )
          update.run(encodeSnapshot(next), next.jobId)
        }
        return rows.length
      })
    )
// #endregion recover

// #region install
export const sqliteLayer = (db: Database) => {
  const store: Port = {
    claim: claim(db),
    reconcileClaim: reconcileClaim(db),
    release: release(db),
    finalize: finalize(db),
    reconcileFinalization: reconcileFinalization(db),
    recoverExpired: recoverExpired(db)
  }
  return Layer.merge(
    JobStorage.layer({
      store,
      operationResponseBudget: Duration.millis(responseBudgetMillis)
    }),
    producerLayer(db)
  )
}
// #endregion install
