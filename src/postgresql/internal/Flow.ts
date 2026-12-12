import { Buffer } from "node:buffer"
import { Effect, Result, Schema } from "effect"
import { define } from "../../FailureCode.js"
import { JobPolicyIncompatible } from "../../JobContract.js"
import type { EncodedJobPayload } from "../../JobContract.js"
import { FailureCode } from "../../JobFailure.js"
import { JobId } from "../../JobId.js"
import { JobAddress } from "../../JobIdentity.js"
import * as Lifecycle from "../../JobLifecycle.js"
import { EpochMillis, maximumMillis, PersistedJobPolicy } from "../../JobPolicy.js"
import * as Store from "../../JobStore.js"
import {
  ChildName,
  childOperation,
  maximumChildren,
  type PreparedChild
} from "../../internal/flow/Plan.js"
import {
  FlowResultReadError,
  maximumResultPage,
  ResultArtifact
} from "../../internal/flow/Results.js"
import type { RawPage, RawRequest } from "../../internal/flow/Results.js"
import { bytesEqual } from "../../internal/codec/CanonicalJson.js"
import { reconcileUntil } from "../../internal/flow/ReconciliationWindow.js"
import {
  decodeFinalizationReceipt,
  sameFinalizationRequest
} from "../../internal/lifecycle/FinalizationReceipt.js"
import type { Tables } from "../PostgreSqlSchema.js"
import type { ApplicationAdapter, TransactionQuery } from "../PostgreSqlTransaction.js"
import { matchesChildIdentity, relations } from "./FlowSchema.js"
import { routeIdentity } from "./MixedRouting.js"
import { dbTime, fromResult, Integer, snapshot, writeSnapshot } from "./Rows.js"
import { unknownResult } from "./Store.js"

const Phase = Schema.Literals(["FanOut", "WaitingChildren", "Collect", "JoinFailed"])
const Root = Schema.Struct({
  phase: Phase,
  join_policy: Schema.Literals(["allSettled", "allSucceeded"]),
  publication_id: Schema.String.pipe(Schema.check(Schema.isUUID(4)), Schema.NullOr)
}).pipe(
  Schema.check(
    Schema.makeFilter((row) => (row.phase === "FanOut") === (row.publication_id === null))
  )
)
const Membership = Schema.Struct({ parent_job_id: JobId })
const Join = Schema.Struct({ pending: Schema.Boolean, failed: Schema.Boolean })
const Observation = Schema.Struct({ now: Integer.pipe(Schema.decodeTo(EpochMillis)) })
const ResultRequest = Schema.Struct({
  child: ChildName,
  after: Schema.Int.pipe(
    Schema.check(Schema.isBetween({ minimum: -1, maximum: maximumChildren - 1 }))
  ),
  limit: Schema.Int.pipe(
    Schema.check(Schema.isBetween({ minimum: 1, maximum: maximumResultPage }))
  )
})
const ResultRow = Schema.Struct({
  child_job_id: JobId,
  child_key: ChildName,
  member_identity_ok: Schema.Boolean,
  ordinal: Schema.Int.pipe(
    Schema.check(Schema.isBetween({ minimum: 0, maximum: maximumChildren - 1 }))
  ),
  outcome: Schema.Literals(["Completed", "Dead", "Isolated", "Cancelled"]),
  state: Lifecycle.JobState,
  last_failure_code: FailureCode.pipe(Schema.NullOr),
  result_required: Schema.Boolean
})
const artifactError = () =>
  new Store.JobStoreProtocolError({ reason: "invalid-artifact" })
const decodeRow = <S extends Schema.Top>(schema: S, row: unknown) =>
  Schema.decodeUnknownEffect(schema)(row).pipe(Effect.mapError(artifactError))
const codes = define({ childFailed: "flow_child_failed" })

const nextVersion = (row: Lifecycle.JobSnapshot) =>
  row.lifecycleVersion >= Number.MAX_SAFE_INTEGER
    ? Effect.fail(artifactError())
    : Effect.succeed(row.lifecycleVersion + 1)

/** Isolated PostgreSQL flow operations. Not installed by the ordinary store. All
 * linked mutations must use the flow capability once the feature is exposed. */
export const make = (
  adapter: ApplicationAdapter,
  mapping: Tables,
  budget: number,
  layout?: "mixed"
) => {
  const { jobs, payloads, roots, members } = relations(mapping)
  const claimFilter = `AND (EXISTS (SELECT 1 FROM ${roots} r WHERE r.parent_job_id=j.id)
     OR EXISTS (SELECT 1 FROM ${members} m WHERE m.child_job_id=j.id))`
  const claimScope = (parent: JobAddress, params: Array<unknown>) => {
    const last = params.push(parent.queue, parent.name, parent.version, childOperation)
    return `AND (
      (j.queue=$${last - 3} AND j.kind=$${last - 2} AND j.version=$${last - 1}
        AND EXISTS (SELECT 1 FROM ${roots} r WHERE r.parent_job_id=j.id))
      OR (j.operation=$${last} AND EXISTS (
        SELECT 1 FROM ${members} m JOIN ${jobs} p ON p.id=m.parent_job_id
        WHERE m.child_job_id=j.id AND m.outcome IS NULL AND j.operation_id=p.id
          AND p.queue=$${last - 3} AND p.kind=$${last - 2} AND p.version=$${last - 1})))`
  }
  const lockJob = (query: TransactionQuery, jobId: JobId, skipLocked = false) =>
    query
      .query(
        `SELECT * FROM ${jobs} WHERE id=$1 FOR UPDATE${skipLocked ? " SKIP LOCKED" : ""}`,
        [jobId]
      )
      .pipe(Effect.map((rows) => rows[0]))
  // Read only after locking the root job in a separate statement: a prior statement's
  // READ COMMITTED snapshot can predate the writer that released that root lock.
  const readRoot = (query: TransactionQuery, jobId: JobId) =>
    query
      .query(`SELECT * FROM ${roots} WHERE parent_job_id=$1`, [jobId])
      .pipe(Effect.flatMap((rows) => decodeRow(Root, rows[0])))

  const preparePublish = Effect.fnUntraced(function* (
    claim: Lifecycle.JobOwnership,
    plan: ReadonlyArray<PreparedChild>
  ) {
    const ownership = { ...claim }
    const publication = yield* Effect.sync(() => globalThis.crypto.randomUUID())
    const rows = yield* Effect.forEach(plan, (child) =>
      Effect.gen(function* () {
        if (child.producer.operationId !== ownership.jobId) {
          return yield* new Store.JobStoreProtocolError({ reason: "invalid-input" })
        }
        if (
          child.policy.leaseDurationMillis - child.policy.attemptTimeoutMillis <
          budget
        ) {
          return yield* new JobPolicyIncompatible()
        }
        const policy = yield* Schema.encodeEffect(PersistedJobPolicy)(child.policy).pipe(
          Effect.mapError(() => new JobPolicyIncompatible())
        )
        return {
          id: globalThis.crypto.randomUUID(),
          alias: child.alias,
          child_key: child.key,
          ordinal: child.ordinal,
          slot: child.producer.slot,
          queue: child.catalog.queue,
          kind: child.catalog.name,
          version: child.catalog.version,
          policy,
          result_required: child.resultRequired,
          format_version: child.encoded.formatVersion,
          payload_hex: Buffer.from(child.encoded.payloadBytes).toString("hex"),
          projection_hex: Buffer.from(child.encoded.semanticProjectionBytes).toString(
            "hex"
          )
        }
      })
    )
    const longestLease = plan.reduce(
      (max, child) => Math.max(max, child.policy.leaseDurationMillis),
      0
    )
    // Frozen command inputs, including exact artifact bytes and IDs, for identical retry.
    const write = unknownResult(
      adapter.ownedTransaction((query) =>
        Effect.gen(function* () {
          const row = yield* lockJob(query, ownership.jobId)
          if (row === undefined || row.state !== "Active") {
            return yield* new Store.JobOwnershipLost()
          }
          const before = yield* fromResult(snapshot(row))
          const root = yield* readRoot(query, ownership.jobId)
          const now = yield* dbTime(query)
          if (root.phase !== "FanOut" || !Lifecycle.isOwned(before, ownership, now)) {
            return yield* new Store.JobOwnershipLost()
          }
          if (longestLease > maximumMillis - now) {
            return yield* new JobPolicyIncompatible()
          }
          const version = yield* nextVersion(before)
          if (rows.length > 0) {
            const parent =
              layout === "mixed"
                ? yield* decodeRow(JobAddress, {
                    queue: row.queue,
                    name: row.kind,
                    version: row.version
                  })
                : undefined
            const batch = JSON.stringify(
              parent === undefined
                ? rows
                : rows.map((child) => ({
                    ...child,
                    mixed_route_key: routeIdentity({
                      _tag: "Child",
                      catalog: {
                        queue: child.queue,
                        name: child.kind,
                        version: child.version
                      },
                      parent,
                      alias: child.alias
                    })
                  }))
            )
            const inserted = yield* query.query(
              `WITH input AS (
                SELECT * FROM jsonb_to_recordset($1::jsonb) AS p(
                  id text, alias text, child_key text, ordinal integer, slot text, queue text,
                  kind text, version integer, policy jsonb, format_version integer,
                   payload_hex text, projection_hex text, result_required boolean, mixed_route_key jsonb
                )
              ), jobs AS (
                INSERT INTO ${jobs} (id,operation,operation_id,slot,queue,kind,version,policy,
                  state,available_at,created_at,updated_at${layout === "mixed" ? ",mixed_route_key" : ""})
                SELECT id,$2,$3,slot,queue,kind,version,policy,'Pending',$4,$4,$4${layout === "mixed" ? ",mixed_route_key" : ""} FROM input
                RETURNING id
              ), payloads AS (
                INSERT INTO ${payloads} (job_id,format_version,payload,projection)
                SELECT i.id,i.format_version,decode(i.payload_hex,'hex'),decode(i.projection_hex,'hex')
                FROM input i JOIN jobs j USING (id) RETURNING job_id
              )
               INSERT INTO ${members} (parent_job_id,child_job_id,alias,child_key,ordinal,result_required)
               SELECT $3,i.id,i.alias,i.child_key,i.ordinal,i.result_required FROM input i JOIN payloads p ON p.job_id=i.id
              RETURNING child_job_id`,
              [batch, childOperation, ownership.jobId, now]
            )
            if (inserted.length !== rows.length) {
              return yield* artifactError()
            }
          }
          yield* query.query(
            `UPDATE ${jobs} SET state=$2,lease_token=NULL,lease_expires_at=NULL,
              lifecycle_version=$3,available_at=$4,updated_at=$4 WHERE id=$1`,
            [
              ownership.jobId,
              rows.length === 0 ? "Pending" : "WaitingChildren",
              version,
              now
            ]
          )
          yield* query.query(
            `UPDATE ${roots} SET phase=$2,publication_id=$3,reconcile_until=$4 WHERE parent_job_id=$1`,
            [
              ownership.jobId,
              rows.length === 0 ? "Collect" : "WaitingChildren",
              publication,
              reconcileUntil(now, budget)
            ]
          )
          return Store.FinalizationResult.Applied()
        })
      ),
      Store.FinalizationResult.Unknown
    )
    const reconcile = unknownResult(
      adapter.ownedTransaction((query) =>
        Effect.gen(function* () {
          const row = (yield* query.query(
            `SELECT j.*,r.phase,r.join_policy,r.publication_id,
              floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint AS now
              FROM ${jobs} j JOIN ${roots} r ON r.parent_job_id=j.id WHERE j.id=$1`,
            [ownership.jobId]
          ))[0]
          if (row === undefined) {
            return Store.FinalizationReconciliation.OwnershipLost()
          }
          const root = yield* decodeRow(Root, row)
          if (root.publication_id === publication) {
            return Store.FinalizationReconciliation.Applied()
          }
          if (root.phase !== "FanOut" || row.state !== "Active") {
            return Store.FinalizationReconciliation.OwnershipLost()
          }
          const before = yield* fromResult(snapshot(row))
          const observation = yield* decodeRow(Observation, row)
          return Lifecycle.isOwned(before, ownership, observation.now)
            ? Store.FinalizationReconciliation.StillOwned()
            : Store.FinalizationReconciliation.OwnershipLost()
        })
      ),
      Store.FinalizationReconciliation.Unknown
    )
    return { write, reconcile }
  })

  const phaseOf = (
    row: Record<string, unknown> | undefined,
    ownership: Lifecycle.JobOwnership
  ) =>
    Effect.gen(function* () {
      if (row === undefined || row.state !== "Active") {
        return yield* new Store.JobOwnershipLost()
      }
      const before = yield* fromResult(snapshot(row))
      const observation = yield* decodeRow(Observation, row)
      if (!Lifecycle.isOwned(before, ownership, observation.now)) {
        return yield* new Store.JobOwnershipLost()
      }
      const child = row.operation === childOperation
      if (
        child !== Schema.is(JobId)(row.member_of) ||
        (child && row.child_identity_ok !== true)
      ) {
        return yield* artifactError()
      }
      if (row.phase === null) {
        return null
      }
      const root = yield* decodeRow(Root, row)
      if (root.phase === "FanOut" || root.phase === "Collect") {
        return root.phase
      }
      return yield* artifactError()
    })
  const phase = (ownership: Lifecycle.JobOwnership) =>
    adapter.ownedTransaction((query) =>
      query
        .query(
          `SELECT j.*,r.phase,r.join_policy,r.publication_id,m.parent_job_id AS member_of,
           ${matchesChildIdentity} AS child_identity_ok,
           floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint AS now
          FROM ${jobs} j LEFT JOIN ${roots} r ON r.parent_job_id=j.id
          LEFT JOIN ${members} m ON m.child_job_id=j.id WHERE j.id=$1`,
          [ownership.jobId]
        )
        .pipe(Effect.flatMap((rows) => phaseOf(rows[0], ownership)))
    )

  const readResult = (row: Record<string, unknown>) =>
    decodeRow(ResultArtifact, {
      formatVersion: row.result_format,
      payloadBytes: row.result_payload,
      semanticProjectionBytes: row.result_projection
    })
  const settlementMatches = Effect.fnUntraced(function* (
    query: TransactionQuery,
    request: Store.FinalizationRequest,
    outcome: typeof Lifecycle.JobState.Type,
    expected: EncodedJobPayload | undefined
  ) {
    const [row] = yield* query.query(
      `SELECT m.finalization_receipt,m.result_format,m.result_payload,m.result_projection
        FROM ${members} m JOIN ${jobs} j ON j.id=m.child_job_id
        WHERE m.child_job_id=$1 AND m.outcome=$2 AND ${matchesChildIdentity}`,
      [request.ownership.jobId, outcome]
    )
    if (row === undefined || row.finalization_receipt === null) {
      return false
    }
    const original = yield* Effect.fromResult(
      Result.mapError(decodeFinalizationReceipt(row.finalization_receipt), artifactError)
    )
    if (!sameFinalizationRequest(original, request)) {
      return false
    }
    if (expected === undefined) {
      return row.result_format === null
    }
    if (row.result_format === null) {
      return false
    }
    const actual = yield* readResult(row)
    return (
      actual.formatVersion === expected.formatVersion &&
      bytesEqual(actual.payloadBytes, expected.payloadBytes) &&
      bytesEqual(actual.semanticProjectionBytes, expected.semanticProjectionBytes)
    )
  })

  const readPage = Effect.fnUntraced(function* (
    ownership: Lifecycle.JobOwnership,
    input: RawRequest
  ) {
    const request = yield* Schema.decodeUnknownEffect(ResultRequest, {
      onExcessProperty: "error"
    })(input).pipe(
      Effect.mapError(() => new FlowResultReadError({ reason: "invalid-request" }))
    )
    return yield* adapter
      .ownedTransaction((query) =>
        Effect.gen(function* () {
          // One statement snapshot for the fence and page in READ COMMITTED.
          // A live Collect with an empty page still returns its parent row.
          const rows = yield* query.query(
            `WITH observed AS MATERIALIZED (
              SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint AS now
            ) SELECT p.*,r.phase,r.join_policy,r.publication_id,
              own.parent_job_id AS member_of,observed.now,page.*
            FROM ${jobs} p JOIN ${roots} r ON r.parent_job_id=p.id
            CROSS JOIN observed
            LEFT JOIN ${members} own ON own.child_job_id=p.id
            LEFT JOIN LATERAL (
               SELECT m.child_job_id,m.child_key,m.ordinal,m.outcome,m.result_required,
                 ${matchesChildIdentity} AS member_identity_ok,
                m.result_format,m.result_payload,m.result_projection,
                j.state AS child_state,j.last_failure_code AS child_failure_code
              FROM ${members} m JOIN ${jobs} j ON j.id=m.child_job_id
              WHERE m.parent_job_id=p.id AND m.alias=$2 AND m.ordinal>$3
              ORDER BY m.ordinal LIMIT $4
            ) page ON true
            WHERE p.id=$1 AND r.phase='Collect' AND p.state='Active'
              AND p.lease_token=$5 AND p.lifecycle_version=$6 AND p.lease_expires_at=$7
              AND p.lease_expires_at > observed.now
            ORDER BY page.ordinal`,
            [
              ownership.jobId,
              request.child,
              request.after,
              request.limit + 1,
              ownership.leaseToken,
              ownership.lifecycleVersion,
              ownership.leaseExpiresAt
            ]
          )
          if ((yield* phaseOf(rows[0], ownership)) !== "Collect") {
            return yield* new FlowResultReadError({ reason: "unavailable" })
          }
          if (rows[0]?.child_job_id === null) {
            return { rows: [], more: false } satisfies RawPage
          }
          const entries = yield* Effect.forEach(rows.slice(0, request.limit), (row) =>
            Effect.gen(function* () {
              const member = yield* decodeRow(ResultRow, {
                ...row,
                state: row.child_state,
                last_failure_code: row.child_failure_code
              })
              const wantedResult =
                member.outcome === "Completed" && member.result_required
              if (
                !member.member_identity_ok ||
                member.outcome !== member.state ||
                wantedResult !== (row.result_format !== null)
              ) {
                return yield* artifactError()
              }
              return {
                childJobId: member.child_job_id,
                key: member.child_key,
                ordinal: member.ordinal,
                outcome: member.outcome,
                failureCode: member.last_failure_code,
                encoded: wantedResult ? yield* readResult(row) : null
              }
            })
          )
          return { rows: entries, more: rows.length > request.limit } satisfies RawPage
        })
      )
      .pipe(
        Effect.mapError((error) =>
          error instanceof FlowResultReadError
            ? error
            : new FlowResultReadError({
                reason:
                  error instanceof Store.JobStoreProtocolError
                    ? "invalid-artifact"
                    : "unavailable"
              })
        )
      )
  })

  const memberOf = Effect.fnUntraced(function* (query: TransactionQuery, childId: JobId) {
    const link = (yield* query.query(
      `SELECT parent_job_id FROM ${members} WHERE child_job_id=$1`,
      [childId]
    ))[0]
    return link === undefined
      ? undefined
      : (yield* decodeRow(Membership, link)).parent_job_id
  })

  // The caller must take this lock before locking a linked child's row.
  const lockParent = Effect.fnUntraced(function* (
    query: TransactionQuery,
    childId: JobId,
    expectedParent?: JobId
  ) {
    const id = yield* memberOf(query, childId)
    if (id === undefined || (expectedParent !== undefined && id !== expectedParent)) {
      return undefined
    }
    const job = yield* lockJob(query, id, expectedParent !== undefined)
    if (job === undefined) {
      return undefined
    }
    return { id, job, flow: yield* readRoot(query, id) }
  })

  const expiredCandidates = (
    query: TransactionQuery,
    queue: string,
    cutoff: number,
    limit: number,
    onlyFlow: boolean
  ) =>
    query.query(
      `WITH candidates AS (
         SELECT j.id FROM ${jobs} j
           WHERE j.state='Active' AND j.lease_expires_at <= $1 AND j.queue=$2 ${onlyFlow ? claimFilter : ""}
           ORDER BY j.lease_expires_at,j.id LIMIT $3
        ) SELECT c.id FROM candidates c LEFT JOIN ${members} m ON m.child_job_id=c.id
          ORDER BY COALESCE(m.parent_job_id,c.id) COLLATE "C",c.id COLLATE "C"`,
      [cutoff, queue, limit]
    )

  const settle = Effect.fnUntraced(function* (
    query: TransactionQuery,
    parent: NonNullable<Effect.Success<ReturnType<typeof lockParent>>>,
    childId: JobId,
    outcome: "Completed" | "Dead" | "Isolated" | "Cancelled",
    now: number,
    result?: EncodedJobPayload,
    receipt?: string
  ) {
    const { id, job, flow } = parent
    if (job.state !== "WaitingChildren" || flow.phase !== "WaitingChildren") {
      return yield* artifactError()
    }
    const updated = yield* query.query(
      `UPDATE ${members} m SET outcome=$3,result_format=$4::integer,result_payload=$5,result_projection=$6,finalization_receipt=$7
        FROM ${jobs} j WHERE m.parent_job_id=$1 AND m.child_job_id=$2 AND m.outcome IS NULL
          AND j.id=m.child_job_id AND ${matchesChildIdentity}
          AND ($3 <> 'Completed' OR m.result_required = ($4::integer IS NOT NULL)) RETURNING m.child_job_id`,
      [
        id,
        childId,
        outcome,
        result?.formatVersion ?? null,
        result?.payloadBytes ?? null,
        result?.semanticProjectionBytes ?? null,
        receipt ?? null
      ]
    )
    if (updated.length !== 1) {
      return yield* artifactError()
    }
    yield* query.query(
      `UPDATE ${roots} SET reconcile_until=GREATEST(COALESCE(reconcile_until,0),$2) WHERE parent_job_id=$1`,
      [id, reconcileUntil(now, budget)]
    )
    const join = yield* decodeRow(
      Join,
      (yield* query.query(
        `SELECT EXISTS(SELECT 1 FROM ${members} WHERE parent_job_id=$1 AND outcome IS NULL) AS pending,
        EXISTS(SELECT 1 FROM ${members} WHERE parent_job_id=$1 AND outcome <> 'Completed') AS failed`,
        [id]
      ))[0]
    )
    if (join.pending) {
      return
    }
    const resume = yield* fromResult(snapshot({ ...job, state: "Pending" }))
    const lifecycleVersion = yield* nextVersion(resume)
    const failed = flow.join_policy === "allSucceeded" && join.failed
    yield* writeSnapshot(query, jobs, {
      ...resume,
      state: failed ? "Dead" : "Pending",
      updatedAt: now,
      availableAt: now,
      completedAt: failed ? now : null,
      lastFailureCode: failed ? codes.childFailed : resume.lastFailureCode,
      lifecycleVersion
    })
    yield* query.query(`UPDATE ${roots} SET phase=$2 WHERE parent_job_id=$1`, [
      id,
      failed ? "JoinFailed" : "Collect"
    ])
    return failed ? ("Dead" as const) : undefined
  })

  return {
    claimScope,
    phase,
    preparePublish,
    lockParent,
    memberOf,
    expiredCandidates,
    settle,
    settlementMatches,
    readPage
  }
}
