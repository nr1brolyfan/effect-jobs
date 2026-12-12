import assert from "node:assert/strict"
import { Cause, Effect, Exit, Schema, SchemaGetter } from "effect"
import { expect, test, vi } from "vitest"
import { makeOperators } from "../../../src/postgresql/internal/Operators.js"
import {
  PostgreSqlFailure,
  PostgreSqlInvalidHandle
} from "../../../src/postgresql/PostgreSqlTransaction.js"
import type {
  ApplicationAdapter,
  TransactionQuery
} from "../../../src/postgresql/PostgreSqlTransaction.js"
import { JobOperatorExpected } from "../../../src/JobOperators.js"
import * as Policy from "../../../src/JobPolicy.js"
import { encodeJobPayload } from "../../../src/JobPayloadCodec.js"

const expected = Schema.decodeSync(JobOperatorExpected)({
  jobId: "source",
  state: "Dead",
  lifecycleVersion: 4
})
const definition = {
  name: "invoice",
  version: 1,
  payload: Schema.Struct({ value: Schema.String })
}
const unavailable: ApplicationAdapter = {
  validate: () => Effect.die("unexpected validate"),
  withTransaction: () => Effect.die("unexpected transaction"),
  ownedTransaction: () => Effect.die("unexpected owned transaction")
}
const error = <A, E>(exit: Exit.Exit<A, E>) =>
  Exit.isFailure(exit) ? Cause.findErrorOption(exit.cause) : undefined

test.each(["foreign-source", "inactive-handle"] as const)(
  "%s fails before query/decode",
  async (reason) => {
    const service = makeOperators(
      { ...unavailable, ambient: Effect.fail(new PostgreSqlInvalidHandle({ reason })) },
      '"jobs"',
      '"payloads"',
      10
    )
    const exit = await Effect.runPromiseExit(
      service.redrive(definition, {
        expected,
        producer: { operation: "manual", operationId: "new", slot: "replacement" }
      })
    )
    expect(error(exit)).toMatchObject({ value: { reason } })
  }
)
test("absent ambient fails and never falls back to a transaction", async () => {
  const fallback = vi.fn(() =>
    Effect.fail(new PostgreSqlInvalidHandle({ reason: "unqualified-handle" }))
  )
  const service = makeOperators(
    {
      validate: fallback,
      withTransaction: fallback,
      ownedTransaction: fallback
    },
    '"jobs"',
    '"payloads"',
    10
  )
  const exit = await Effect.runPromiseExit(service.cancel(expected))
  expect(fallback).not.toHaveBeenCalled()
  assert(Exit.isFailure(exit))
  expect(exit.cause.reasons).toMatchObject([
    {
      _tag: "Fail",
      error: { _tag: "PostgreSqlInvalidHandle", reason: "unqualified-handle" }
    }
  ])
})
test("unknown provider query failure is preserved without retry", async () => {
  let calls = 0
  const query: TransactionQuery = {
    query: () => {
      calls++
      return Effect.fail(new PostgreSqlFailure({ commitKnowledge: "Unknown" }))
    }
  }
  const service = makeOperators(
    { ...unavailable, ambient: Effect.succeed(query) },
    '"jobs"',
    '"payloads"',
    10
  )
  expect(error(await Effect.runPromiseExit(service.cancel(expected)))).toMatchObject({
    value: { commitKnowledge: "Unknown" }
  })
  expect(calls).toBe(1)
})
test("redrive snapshots both source buffers before decoding and samples DB time afterward", async () => {
  const encoded = await Effect.runPromise(
    encodeJobPayload(definition.payload, { value: "safe" })
  )
  const calls: string[] = []
  const originalPayload = new Uint8Array(encoded.payloadBytes)
  const originalProjection = new Uint8Array(encoded.semanticProjectionBytes)
  const payload = Schema.Struct({
    value: Schema.String.pipe(
      Schema.decodeTo(Schema.String, {
        decode: SchemaGetter.transformEffect((value) =>
          Effect.sync(() => {
            calls.push("decode")
            encoded.payloadBytes.fill(0)
            encoded.semanticProjectionBytes.fill(0)
            return value
          })
        ),
        encode: SchemaGetter.passthrough()
      })
    )
  })
  const query: TransactionQuery = {
    query: (sql, values) =>
      Effect.sync(() => {
        if (sql.startsWith("SELECT j.*")) {
          calls.push("lock")
          expect(sql).toContain("FOR UPDATE OF j")
          expect(values).toEqual([expected.jobId])
          return [
            {
              id: "source",
              original_source_job_id: null,
              source_job_id: null,
              redrive_kind: null,
              state: "Dead",
              lifecycle_version: 4,
              policy: Schema.encodeSync(Policy.PersistedJobPolicy)(Policy.defaultPolicy),
              available_at: 100,
              updated_at: 100,
              created_at: null,
              attempts_made: 3,
              stalled_count: 0,
              lease_token: null,
              lease_expires_at: null,
              completed_at: 100,
              last_failure_code: null,
              initial_available_at: null,
              queue: "billing",
              kind: "invoice",
              version: 1,
              operation: "old",
              operation_id: "source",
              slot: "old",
              format_version: 1,
              payload: encoded.payloadBytes,
              projection: encoded.semanticProjectionBytes
            }
          ]
        }
        if (sql.startsWith("SELECT floor")) {
          calls.push("DB time")
          return [{ now: "200" }]
        }
        if (sql.startsWith('INSERT INTO "jobs"')) {
          calls.push("insert job")
          expect(values?.slice(8, 11)).toEqual([200, 200, 200])
          return [{ id: values?.[0] }]
        }
        if (sql.startsWith('INSERT INTO "payloads"')) {
          calls.push("insert payload")
          expect(values?.slice(1)).toEqual([
            encoded.formatVersion,
            originalPayload,
            originalProjection
          ])
          return []
        }
        throw new Error("unexpected SQL")
      })
  }
  const service = makeOperators(
    { ...unavailable, ambient: Effect.succeed(query) },
    '"jobs"',
    '"payloads"',
    10
  )
  const result = await Effect.runPromise(
    service.redrive(
      { ...definition, payload },
      {
        expected,
        producer: { operation: "manual", operationId: "new", slot: "replacement" }
      }
    )
  )
  expect(result).toMatchObject({ source: expected, inserted: true, dbNow: 200 })
  expect(result.jobId).not.toBe(expected.jobId)
  expect(calls).toEqual(["lock", "decode", "DB time", "insert job", "insert payload"])
})
