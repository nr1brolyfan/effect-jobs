// Pinned native SQL and OTLP APIs are the integration under test.
// @effect-diagnostics unstableApiUsage:off
import assert from "node:assert/strict"
import { Cause, Context, Duration, Effect, Exit, Layer, Logger, Tracer } from "effect"
import { HttpClient, HttpClientResponse } from "effect/http"
import { OtlpExporter, OtlpSerialization, OtlpTracer } from "effect/observability"
import { makeWithTransaction } from "effect/sql/SqlClient"
import type { TransactionConnection } from "effect/sql/SqlClient"
import type { Connection } from "effect/sql/SqlConnection"
import { ConnectionError, SqlError } from "effect/sql/SqlError"
import { it } from "vitest"
import * as Native from "../../../src/postgresql/PostgreSqlNative.js"
import { PostgreSqlFailure } from "../../../src/postgresql/PostgreSqlTransaction.js"
import { decodeTrace } from "./OtlpTraceFixture.js"

const canary = "SYNTHETIC_SQL_CONTROL_CANARY"
const appCanary = "SYNTHETIC_APP_POSITIVE_CONTROL"
const bodyFailure = { marker: "SYNTHETIC_BODY_CANARY" }
const mixedDefect = new Error("SYNTHETIC_MIXED_DEFECT")
const providerError = () =>
  new SqlError({
    reason: new ConnectionError({ cause: new Error(canary), message: canary })
  })

type CapturedSpan = ReturnType<typeof decodeTrace>[number]

const assertOwnedSql = (
  captured: CapturedSpan[],
  expected: ReadonlyArray<readonly [name: string, outcome: "success" | "unknown"]>
) => {
  const sql = captured.filter((span) => span.name !== "application.positive")
  assert.deepEqual(
    sql.map((span) => span.name).sort(),
    expected.map((entry) => entry[0]).sort()
  )
  const transaction = sql.find((span) => span.name === "sql.transaction")
  assert.ok(transaction)
  for (const [name, outcome] of expected) {
    const span = sql.find((candidate) => candidate.name === name)
    assert.ok(span)
    assert.deepEqual(span.status, { code: 0 }, name)
    assert.deepEqual(span.events, [], name)
    assert.equal(span.attributes.length, name === "sql.transaction" ? 1 : 2, name)
    assert.deepEqual(
      Object.fromEntries(
        span.attributes.map((attribute) => [attribute.key, attribute.value])
      ),
      {
        "jobs.native.outcome": { stringValue: outcome },
        ...(name === "sql.transaction"
          ? {}
          : { "db.operation.name": { stringValue: name } })
      },
      name
    )
    if (name !== "sql.transaction") {
      assert.equal(span.parentSpanId, transaction.spanId, name)
      assert.equal(span.traceId, transaction.traceId, name)
    }
  }
  return transaction
}

for (const encoding of ["json", "protobuf"] as const) {
  for (const fault of [
    "begin",
    "commit",
    "rollback",
    "release",
    "mixed",
    "interrupt",
    "body",
    "success"
  ] as const) {
    it(`native ${fault}: preserves channels and protects SQL span through ${encoding} serialization`, async () => {
      const bodies: Uint8Array[] = []
      const contentTypes: Array<string | undefined> = []
      const spans: Tracer.Span[] = []
      const connection = {} as Connection
      const transactionService = Context.Service<
        TransactionConnection,
        readonly [Connection, number]
      >(`test/native/${fault}`)
      const client = HttpClient.make((request) => {
        if (request.body._tag === "Uint8Array") {
          bodies.push(request.body.body)
          contentTypes.push(request.headers["content-type"])
        }
        return Effect.succeed(HttpClientResponse.fromWeb(request, new Response("{}")))
      })
      let rollback = 0
      let commit = 0
      let release = 0
      const withTransaction = makeWithTransaction({
        transactionService,
        spanAttributes: [],
        acquireConnection: () =>
          Effect.acquireRelease(Effect.succeed(connection), () =>
            Effect.suspend(() => {
              release++
              return fault === "release" ? Effect.die(providerError()) : Effect.void
            })
          ),
        begin: () => (fault === "begin" ? Effect.fail(providerError()) : Effect.void),
        savepoint: () => Effect.void,
        commit: () =>
          Effect.suspend(() => {
            commit++
            return fault === "commit"
              ? Effect.fail(providerError())
              : fault === "mixed"
                ? Effect.failCause(
                    Cause.combine(Cause.fail(providerError()), Cause.die(mixedDefect))
                  )
                : Effect.void
          }),
        rollback: () =>
          Effect.suspend(() => {
            rollback++
            return fault === "rollback" ? Effect.fail(providerError()) : Effect.void
          }),
        rollbackSavepoint: () => Effect.void
      })
      const adapter = Native.make({
        client: { transactionService, withTransaction },
        operationTimeout: Duration.millis(100)
      })
      let interruptor: number | undefined
      const body =
        fault === "interrupt"
          ? Effect.gen(function* () {
              interruptor = yield* Effect.fiberId
              return yield* Effect.interrupt
            })
          : fault === "body" || fault === "rollback"
            ? Effect.fail(bodyFailure)
            : Effect.void
      const exit = await Effect.runPromise(
        Effect.gen(function* () {
          const exporter = yield* OtlpTracer.make({
            url: "http://synthetic.invalid/v1/traces",
            resource: { serviceName: "jobs-synthetic", serviceVersion: "test" },
            exportInterval: "1 hour",
            maxBatchSize: 100,
            shutdownTimeout: "100 millis"
          })
          const host = Tracer.make({
            context: exporter.context,
            span(options) {
              const span = exporter.span(options)
              spans.push(span)
              return span
            }
          })
          // Flush the application-only batch separately as the missing-SQL control.
          yield* Effect.die(new Error(appCanary)).pipe(
            Effect.withSpan("application.positive"),
            Effect.withTracer(host),
            Effect.exit
          )
          const flusher = yield* OtlpExporter.Flusher
          yield* flusher.flush
          const result = yield* adapter
            .ownedTransaction(() => body)
            .pipe(Effect.withTracer(host), Effect.exit)
          yield* flusher.flush
          return result
        }).pipe(
          Effect.provideService(HttpClient.HttpClient, client),
          Effect.provide(
            Layer.mergeAll(
              encoding === "json"
                ? OtlpSerialization.layerJson
                : OtlpSerialization.layerProtobuf,
              OtlpExporter.layerFlusher,
              Logger.layer([])
            )
          ),
          Effect.scoped
        )
      )
      const sql = spans.find((span) => span.name === "sql.transaction")
      assert.ok(sql?.status._tag === "Ended")
      assert.deepEqual(sql.status.exit, Exit.void)

      const [applicationFrame, ...sqlFrames] = bodies
      assert.ok(applicationFrame?.length)
      const application = decodeTrace(applicationFrame, encoding)
      assert.deepEqual(
        application.map((span) => span.name),
        ["application.positive"]
      )
      const [appSpan] = application
      assert.ok(appSpan)
      assert.deepEqual(appSpan.status, { code: 2, message: appCanary })
      assert.ok(
        appSpan.events.some(
          (event) =>
            event.name === "exception" &&
            event.attributes.some(
              (attribute) =>
                attribute.key === "exception.message" &&
                attribute.value.stringValue === appCanary
            )
        )
      )
      const expectedControls: ReadonlyArray<readonly [string, "success" | "unknown"]> = [
        ["sql.transaction", fault === "success" ? "success" : "unknown"],
        ["BEGIN", fault === "begin" ? "unknown" : "success"],
        ...(["commit", "mixed", "release", "success"].includes(fault)
          ? [
              [
                "COMMIT",
                fault === "commit" || fault === "mixed" ? "unknown" : "success"
              ] as const
            ]
          : []),
        ...(["body", "rollback", "interrupt"].includes(fault)
          ? [["ROLLBACK", fault === "rollback" ? "unknown" : "success"] as const]
          : [])
      ]
      const assertNoCanaries = (text: string) => {
        assert.ok(!text.includes(canary))
        assert.ok(!text.includes(bodyFailure.marker))
        assert.ok(!text.includes(mixedDefect.message))
      }
      const appBytes = Buffer.from(applicationFrame).toString("utf8")
      assert.ok(appBytes.includes(appCanary))
      assertNoCanaries(appBytes)
      // App-only bytes pass the old export oracle even though the local SQL span ended.
      assert.throws(
        () => assertOwnedSql(application, expectedControls),
        assert.AssertionError
      )

      assert.equal(sqlFrames.length, 1)
      assert.deepEqual(
        contentTypes,
        Array(2).fill(encoding === "json" ? "application/json" : "application/x-protobuf")
      )
      const exportedSql = sqlFrames.flatMap((frame) => decodeTrace(frame, encoding))
      const exportedTransaction = assertOwnedSql(exportedSql, expectedControls)
      assert.equal(exportedTransaction.spanId, sql.spanId)
      assertNoCanaries(Buffer.concat(sqlFrames).toString("utf8"))
      assertNoCanaries(JSON.stringify(exportedSql))

      if (fault === "success") {
        assert.deepEqual(exit, Exit.void)
      } else {
        assert.ok(Exit.isFailure(exit))
        const unknown = new PostgreSqlFailure({ commitKnowledge: "Unknown" })
        const expected = {
          begin: Cause.fail(unknown),
          commit: Cause.fail(unknown),
          rollback: Cause.combine(Cause.fail(bodyFailure), Cause.fail(unknown)),
          release: Cause.fail(unknown),
          mixed: Cause.combine(Cause.fail(unknown), Cause.die(mixedDefect)),
          interrupt: Cause.interrupt(interruptor),
          body: Cause.fail(bodyFailure)
        }[fault]
        assert.deepEqual(exit.cause.reasons, expected.reasons)
        if (fault === "interrupt") {
          assert.ok(interruptor !== undefined)
        }
        if (fault === "body" || fault === "rollback") {
          const [reason] = exit.cause.reasons
          assert.ok(reason && Cause.isFailReason(reason))
          assert.equal(reason.error, bodyFailure)
        }
        if (fault === "mixed") {
          const reason = exit.cause.reasons[1]
          assert.ok(reason && Cause.isDieReason(reason))
          assert.equal(reason.defect, mixedDefect)
          // Same reason count and no provider canary; wrong reason channels.
          const wrong = Cause.combine(Cause.fail(unknown), Cause.fail(mixedDefect))
          assert.equal(wrong.reasons.length, expected.reasons.length)
          assert.ok(!Cause.pretty(wrong).includes(canary))
          assert.throws(
            () => assert.deepEqual(wrong.reasons, expected.reasons),
            assert.AssertionError
          )
        }
      }
      assert.equal(release, 1)
      assert.equal(rollback, ["body", "rollback", "interrupt"].includes(fault) ? 1 : 0)
      assert.equal(
        commit,
        ["commit", "mixed", "release", "success"].includes(fault) ? 1 : 0
      )
    })
  }
}
