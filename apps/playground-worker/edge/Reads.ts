import type * as Jobs from "@effect-jobs/playground-contracts/Jobs"
import { sameSandbox } from "@effect-jobs/playground-contracts/LiveProtocol"
import { hasRecordedRejection } from "@effect-jobs/playground-contracts/Repairs"
import type { SandboxRef } from "@effect-jobs/playground-contracts/Sandbox"
import { PlaygroundError } from "@effect-jobs/playground-contracts/Services"
import { Effect, Schema } from "effect"
import type { Storage } from "effect-jobs/DurableObjectSqlite"
import { makeReader } from "../src/server/read/PostgreSqlRead.js"
import { current } from "./Runtime.js"

const fields = `j.jobId,j.queue,j.name,j.version,j.state,j.availableAt,j.updatedAt,j.completedAt,
  j.finalizedAttempts,j.stalledCount,j.lifecycleVersion,j.lastFailureCode,o.accepted,o.invocations,
  r.jobId AS successor,r.completedAt AS resolvedAt`

const scope = `FROM orders o JOIN jobs j ON j.jobId=o.jobId
  LEFT JOIN orders child ON child.source=o.jobId AND child.generation=o.generation
  LEFT JOIN jobs r ON r.jobId=child.jobId AND r.state='Completed' WHERE o.generation=?`

const failed = "j.state IN ('Dead','Isolated')"
type Row = Record<string, string | number | null | ArrayBuffer>

const summary = (row: Row) => ({
  jobId: row.jobId,
  catalog: { queue: row.queue, name: row.name, version: row.version },
  state: row.state,
  availableAt: row.availableAt,
  updatedAt: row.updatedAt,
  completedAt: row.completedAt,
  finalizedAttempts: row.finalizedAttempts,
  stalledCount: row.stalledCount,
  lifecycleVersion: row.lifecycleVersion,
  lastFailureCode: row.lastFailureCode
})

const problem = (row: Row) => ({
  rootJobId: row.jobId,
  state: row.successor ? "Resolved" : "Open",
  version: row.successor ? 2 : 1,
  updatedAt: row.resolvedAt ?? row.updatedAt,
  activeSuccessorJobId: null,
  outcomeKnowledge: hasRecordedRejection({
    state: row.state,
    accepted: row.accepted === 1,
    invocations: row.invocations,
    failureCode: row.lastFailureCode
  })
    ? "KnownFailure"
    : "Unknown",
  resolution: row.successor
    ? { kind: "SuccessorCompleted", reason: null, observedAt: row.resolvedAt, successorJobId: row.successor }
    : null
})

const policy = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown))
const bytes = (blob: unknown) => (blob instanceof ArrayBuffer ? new Uint8Array(blob) : null)
type Query = () => unknown

export const make = (storage: Storage) => {
  const sql = storage.sql

  const snapshot = (ref: SandboxRef, read: Query) => () =>
    storage.transactionSync(() => {
      const active = current(sql)

      if (!active || !sameSandbox(ref, active.ref)) {
        throw new PlaygroundError({ code: "stale-generation" })
      }

      return [read()]
    })

  const list = (problems: boolean) => (ref: SandboxRef, request: Jobs.ListJobs, after: string | null) =>
    snapshot(ref, () => {
      const f = request.filters
      const values: (string | number)[] = [ref.generation]
      let where = problems ? ` AND ${failed}` : ""

      const add = (predicate: string, value: string | number | undefined) => {
        if (value !== undefined) {
          where += ` AND ${predicate}`
          values.push(value)
        }
      }

      add("j.state=?", f.state)
      add("j.name=?", f.name)
      add("j.queue=?", f.queue)
      add("j.lastFailureCode=?", f.failure)
      add("j.updatedAt>=?", f.updatedFrom)
      add("j.updatedAt<?", f.updatedBefore)
      add("o.orderId=?", f.order)
      add("(CASE WHEN r.jobId IS NULL THEN 'Open' ELSE 'Resolved' END)=?", f.resolution)

      if (f.needsAttention) {
        where += " AND r.jobId IS NULL"
      }

      if (f.search) {
        where += " AND (instr(lower(j.jobId),?) OR instr(lower(o.orderId),?) OR instr(lower(o.customer),?))"
        const search = f.search.toLowerCase()
        values.push(search, search, search)
      }

      const totals = sql
        .exec<{ state: string; count: number; resolved: number }>(
          `SELECT j.state,count(*) AS count,count(r.jobId) AS resolved ${scope} GROUP BY j.state`,
          ref.generation
        )
        .toArray()

      const stats: Record<string, number> = {
        total: 0,
        Pending: 0,
        RetryScheduled: 0,
        Active: 0,
        Completed: 0,
        Dead: 0,
        Cancelled: 0,
        Isolated: 0
      }

      let resolved = 0

      for (const row of totals) {
        stats[row.state] = row.count
        stats.total! += row.count
        resolved += row.resolved
      }

      const open = stats.Dead! + stats.Isolated! - resolved

      const counts = sql
        .exec<{ code: string | null; count: number }>(
          `SELECT j.lastFailureCode AS code,count(*) AS count ${scope}${where} GROUP BY j.lastFailureCode ORDER BY count DESC,code`,
          ...values
        )
        .toArray()

      add("j.jobId>?", after ?? undefined)

      const rows = sql
        .exec(`SELECT ${fields} ${scope}${where} ORDER BY j.jobId LIMIT ?`, ...values, request.limit + 1)
        .toArray()

      return {
        status: "ok",
        stats,
        attentionStats: { Open: open, InProgress: 0, Resolved: resolved, needsAttention: open },
        filteredTotal: counts.reduce((sum, row) => sum + row.count, 0),
        failureCounts: counts.filter((row) => row.code !== null).slice(0, 50),
        items: rows.map((row) =>
          problems ? { problem: problem(row), representative: summary(row) } : summary(row)
        )
      }
    })

  const detail = (ref: SandboxRef, request: Jobs.JobDetailRequest) => {
    const row = sql
      .exec(
        `SELECT ${fields},j.createdAt,j.leaseExpiresAt,j.operation,j.operationId,j.slot,j.policy,o.orderId,o.customer,o.store,o.source
      ${scope} AND j.jobId=?`,
        ref.generation,
        request.jobId
      )
      .toArray()[0]

    if (!row) {
      return {
        status: "ok",
        detail: null,
        problem: null,
        provider: null,
        lineage: null,
        format_version: null,
        payload: null,
        projection: null,
        related: [],
        history: []
      }
    }

    const artifact = sql
      .exec("SELECT formatVersion,payload,projection FROM payloads WHERE jobId=?", request.jobId)
      .one()

    const root =
      typeof row.source === "string"
        ? sql.exec(`SELECT ${fields} ${scope} AND j.jobId=?`, ref.generation, row.source).one()
        : row

    const issue = root.state === "Dead" || root.state === "Isolated" ? problem(root) : null
    const now = Date.now()

    const history: { key: string; item: unknown }[] = [
      { key: "1", item: { _tag: "Snapshot", job: summary(row), observedAt: row.updatedAt } }
    ]

    const related = []

    if (root.successor) {
      related.push({
        jobId: row.source ?? root.successor,
        state: row.source ? root.state : "Completed",
        kind: row.source ? null : "CorrectedRedrive",
        sourceAvailable: true
      })

      history.push({
        key: "2",
        item: {
          _tag: "Resolution",
          rootJobId: root.jobId,
          state: "Resolved",
          kind: "SuccessorCompleted",
          reason: null,
          observedAt: root.resolvedAt
        }
      })
    }

    return {
      status: "ok",
      detail: {
        sandbox: ref,
        job: summary(row),
        createdAt: row.createdAt,
        leaseObservation:
          row.state === "Active"
            ? { status: Number(row.leaseExpiresAt) <= now ? "Expired" : "Held", observedAt: now }
            : null,
        producer: { operation: row.operation, operationId: row.operationId, slot: row.slot },
        policy: policy(row.policy),
        relations: { syntheticOrderId: row.orderId, syntheticActor: row.customer, syntheticTenant: row.store }
      },
      problem: issue ? { rootJobId: root.jobId, problem: issue } : null,
      provider: row.invocations ? { accepted: row.accepted === 1, invocations: row.invocations } : null,
      lineage: row.source
        ? { originalSourceJobId: row.source, sourceJobId: row.source, kind: "CorrectedRedrive" }
        : null,
      format_version: artifact.formatVersion,
      payload: bytes(artifact.payload),
      projection: bytes(artifact.projection),
      history,
      related
    }
  }

  const subread =
    (history: boolean) => (ref: SandboxRef, request: Jobs.JobDetailRequest, after: string | null) =>
      snapshot(ref, () => {
        const row = detail(ref, request)

        return {
          status: "ok",
          found: !!row.detail,
          items: history
            ? row.history.filter((entry) => !after || entry.key > after)
            : row.related.filter(
                (entry) => !after || (typeof entry.jobId === "string" && entry.jobId > after)
              )
        }
      })

  return makeReader<Query>(
    {
      list: list(false),
      problems: list(true),
      history: subread(true),
      related: subread(false),
      detail: (ref, request) => snapshot(ref, () => detail(ref, request))
    },
    (query) => Effect.try({ try: query, catch: () => new PlaygroundError({ code: "unavailable" }) }),
    "synthetic-sqlite"
  )
}
