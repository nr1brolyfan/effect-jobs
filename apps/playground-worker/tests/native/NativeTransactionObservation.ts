// @effect-diagnostics unstableApiUsage:off
import { Cause, Effect, Exit, Layer, Option, Tracer } from "effect"
import { HttpClient, HttpClientResponse } from "effect/http"
import { OtlpExporter, OtlpSerialization, OtlpTracer } from "effect/observability"
import { SqlClient } from "effect/sql/SqlClient"
import type { SqlError } from "effect/sql/SqlError"
import * as NativeTransaction from "../../src/persistence/NativeTransaction.js"

export const sqlCanary = "synthetic_statement_text_canary"
export const postgresCanary = "synthetic_postgres_parameter_canary"
export const mixedCanary = "synthetic_transaction_defect_canary"
export const callerCanary = "synthetic_caller_exception_control"

export const capture = Effect.gen(function* () {
  const sql = yield* SqlClient
  let bytes: Uint8Array | undefined
  const client = HttpClient.make((request) =>
    Effect.sync(() => {
      if (
        bytes !== undefined ||
        request.body._tag !== "Uint8Array" ||
        request.body.body.length > 32_768
      ) {
        throw new Error("Expected one bounded native OTLP frame")
      }
      bytes = request.body.body
      return HttpClientResponse.fromWeb(request, new Response(null, { status: 202 }))
    })
  )
  const exporter = yield* OtlpTracer.make({
    url: "http://synthetic.invalid/v1/traces",
    resource: { serviceName: "playground-native-privacy" },
    exportInterval: "1 hour",
    shutdownTimeout: "100 millis"
  }).pipe(Effect.provideService(HttpClient.HttpClient, client))
  const hostSpans = new Map<string, Tracer.Span>()
  const host = Tracer.make({
    span(options) {
      if (Option.isSome(options.parent)) {
        const parent = options.parent.value
        const original = hostSpans.get(parent.spanId)
        if (original !== undefined && original !== parent) {
          throw new Error("Custom exporter received a wrapped parent")
        }
      }
      const span = exporter.span(options)
      hostSpans.set(span.spanId, span)
      return span
    }
  })
  let runs = 0
  const insert = (id: number) =>
    sql`INSERT INTO native_application.native_privacy_rows (id) VALUES (${id})`
  const defect = new Error(mixedCanary)
  let rejected: SqlError | undefined
  const success = NativeTransaction.withTransaction(
    sql,
    Effect.gen(function* () {
      runs++
      yield* insert(1)
      return 42
    })
  )
  const failure = NativeTransaction.withTransaction(
    sql,
    Effect.gen(function* () {
      runs++
      yield* insert(2)
      // Same name and kind as the pinned PgClient statement span.
      yield* Effect.die(new Error(callerCanary)).pipe(
        Effect.withSpan("native_application", {
          kind: "client",
          attributes: { "fixture.caller": true, "db.query.text": "caller-owned" }
        }),
        Effect.exit
      )
      return yield* sql
        .unsafe(`SELECT $1::integer /* ${sqlCanary} */`, [postgresCanary])
        .pipe(
          Effect.catch((error) => {
            rejected = error
            return Effect.failCause(
              Cause.fromReasons([
                Cause.makeFailReason(error),
                Cause.makeDieReason(defect),
                Cause.makeInterruptReason(41)
              ])
            )
          })
        )
    }).pipe(Effect.exit, Effect.withSpan("fixture.body"), Effect.flatten)
  )
  const exits = yield* Effect.gen(function* () {
    const value = yield* success
    const exit = yield* Effect.exit(failure)
    return { value, exit }
  }).pipe(Effect.withSpan("fixture.parent"), Effect.withTracer(host))
  const reasons = Exit.isFailure(exits.exit) ? exits.exit.cause.reasons : []
  const [fail, die, interrupt] = reasons
  if (
    exits.value !== 42 ||
    runs !== 2 ||
    reasons.length !== 3 ||
    rejected === undefined ||
    fail === undefined ||
    !Cause.isFailReason(fail) ||
    fail.error !== rejected ||
    die === undefined ||
    !Cause.isDieReason(die) ||
    die.defect !== defect ||
    interrupt === undefined ||
    !Cause.isInterruptReason(interrupt) ||
    interrupt.fiberId !== 41
  ) {
    return yield* Effect.die("Native transaction changed its value or exact Cause")
  }
  yield* (yield* OtlpExporter.Flusher).flush
  if (bytes === undefined) {
    return yield* Effect.die("Native OTLP capture was empty")
  }
  return new TextDecoder().decode(bytes)
}).pipe(
  Effect.scoped,
  Effect.provide(Layer.mergeAll(OtlpExporter.layerFlusher, OtlpSerialization.layerJson))
)
