import { Cause, Effect, Exit, Metric, Schema } from "effect"
import { PersistedJobPolicy } from "../../../src/JobPolicy.js"
import { expect, it } from "vitest"
import { ClaimResult } from "../../../src/JobStore.js"
import { makeStore } from "../../../src/postgresql/internal/Store.js"
import {
  PostgreSqlFailure,
  PostgreSqlInvalidHandle
} from "../../../src/postgresql/PostgreSqlTransaction.js"
import type {
  ApplicationAdapter,
  PostgreSqlError,
  TransactionQuery
} from "../../../src/postgresql/PostgreSqlTransaction.js"
import { now, pending, prepared, request } from "./fixtures.js"

const row = () => {
  const snapshot = pending()
  const artifact = prepared()
  return {
    id: snapshot.jobId,
    policy: Schema.encodeSync(PersistedJobPolicy)(snapshot.policy),
    state: snapshot.state,
    available_at: snapshot.availableAt,
    updated_at: snapshot.updatedAt,
    created_at: null,
    attempts_made: snapshot.finalizedAttempts,
    stalled_count: snapshot.stalledCount,
    lifecycle_version: snapshot.lifecycleVersion,
    lease_token: null,
    lease_expires_at: null,
    completed_at: null,
    last_failure_code: null,
    queue: artifact.catalog.queue,
    name: artifact.catalog.name,
    version: artifact.catalog.version,
    operation: artifact.producer.operation,
    slot: artifact.producer.slot,
    operation_id: artifact.producer.operationId,
    initial_available_at: null,
    format_version: artifact.encoded.formatVersion,
    payload: artifact.encoded.payloadBytes,
    projection: artifact.encoded.semanticProjectionBytes
  }
}

const unknown = new PostgreSqlFailure({ commitKnowledge: "Unknown" })
const notCommitted = new PostgreSqlFailure({ commitKnowledge: "NotCommitted" })
const invalidHandle = new PostgreSqlInvalidHandle({ reason: "inactive-handle" })
const defect = new Error("probe defect")
const failures: ReadonlyArray<readonly [string, Cause.Cause<PostgreSqlError>, boolean]> =
  [
    ["unknown commit", Cause.fail(unknown), true],
    ["known observation failure", Cause.fail(notCommitted), true],
    ["unhandled tag", Cause.fail(invalidHandle), false],
    ["defect", Cause.die(defect), false],
    ["interruption", Cause.interrupt(41), false],
    [
      "mixed failure and defect",
      Cause.combine(Cause.fail(unknown), Cause.die(defect)),
      false
    ],
    [
      "mixed failure and interruption",
      Cause.combine(Cause.fail(unknown), Cause.interrupt(42)),
      false
    ]
  ]

it.each(failures)(
  "preserves claim probe recovery for %s without replay",
  async (_name, cause, isUnconfirmed) => {
    let transactions = 0
    let writes = 0
    const query: TransactionQuery = {
      query: (sql) => {
        if (transactions === 2) {
          return Effect.failCause(cause)
        }
        if (sql.startsWith("SELECT floor")) {
          return Effect.succeed([{ now }])
        }
        if (sql.startsWith("SELECT j.*")) {
          return Effect.succeed([row()])
        }
        if (sql.startsWith("UPDATE")) {
          writes++
          return Effect.succeed([])
        }
        return Effect.die("unexpected query")
      }
    }
    const adapter: ApplicationAdapter = {
      validate: () => Effect.succeed(query),
      withTransaction: (body) => body({}),
      ownedTransaction: (body) =>
        Effect.suspend(() => {
          transactions++
          return body(query)
        })
    }
    const actual = await Effect.runPromiseExit(
      makeStore(adapter, "jobs", "payloads", 10).claim(request)
    )
    if (isUnconfirmed) {
      expect(actual).toEqual(Exit.succeed(ClaimResult.Unknown()))
    } else {
      expect(Exit.isFailure(actual) && actual.cause.reasons).toEqual(cause.reasons)
    }
    expect(transactions).toBe(2)
    expect(writes).toBe(1)
  }
)

it.each(["acknowledged", "response lost"] as const)(
  "counts a quarantined row only when commit is %s",
  async (acknowledgement) => {
    let writes = 0
    const query: TransactionQuery = {
      query: (sql) => {
        if (sql.startsWith("SELECT floor")) {
          return Effect.succeed([{ now }])
        }
        if (sql.startsWith("SELECT j.*")) {
          return Effect.succeed([{ ...row(), last_failure_code: "x".repeat(129) }])
        }
        if (sql.startsWith("UPDATE") && sql.includes("state='Isolated'")) {
          writes++
          return Effect.succeed([])
        }
        return Effect.die("unexpected quarantine query")
      }
    }
    const adapter: ApplicationAdapter = {
      validate: () => Effect.succeed(query),
      withTransaction: (body) => body({}),
      ownedTransaction: (body) =>
        Effect.suspend(() => {
          const transaction = body(query)
          return acknowledgement === "acknowledged"
            ? transaction
            : transaction.pipe(Effect.andThen(Effect.fail(unknown)))
        })
    }
    const isolated = Metric.snapshot.pipe(
      Effect.map((metrics) => {
        const metric = metrics.find(
          (entry) =>
            entry.id === "effect_jobs_transition_total" &&
            entry.attributes?.["jobs.state"] === "Isolated"
        )
        return metric?.type === "Counter" ? Number(metric.state.count) : 0
      })
    )
    await Effect.runPromise(
      Effect.gen(function* () {
        const before = yield* isolated
        const result = yield* makeStore(adapter, "jobs", "payloads", 10).claim(request)
        const committed = acknowledgement === "acknowledged"
        expect(result).toEqual(committed ? ClaimResult.Empty() : ClaimResult.Unknown())
        expect(writes).toBe(1)
        expect((yield* isolated) - before).toBe(committed ? 1 : 0)
      })
    )
  }
)
