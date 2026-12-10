// @effect-diagnostics unstableApiUsage:off
import assert from "node:assert/strict"
import { Effect, Metric, References, Tracer } from "effect"
import { HttpClient, HttpClientResponse } from "effect/http"
import {
  Otlp,
  OtlpExporter,
  type OtlpLogger,
  type OtlpMetrics,
  type OtlpTracer
} from "effect/observability"
import { expect, it } from "vitest"
import { observe } from "../../../src/JobTelemetry.js"

type SignalFrame = Partial<
  OtlpLogger.LogsData & OtlpMetrics.MetricsData & OtlpTracer.TraceData
>

it("keeps ambient request metadata off owned OTLP records and preserves caller context", async () => {
  const bodies: Uint8Array[] = []
  const transport = HttpClient.make((request) => {
    if (request.body._tag === "Uint8Array") {
      bodies.push(request.body.body)
    }
    return Effect.succeed(HttpClientResponse.fromWeb(request, new Response("{}")))
  })
  const exporter = Otlp.layerJson({
    baseUrl: "http://synthetic.invalid",
    resource: {
      serviceName: "synthetic-observer",
      attributes: { "deployment.environment": "synthetic-local" }
    },
    loggerMergeWithExisting: false,
    loggerExportInterval: "1 hour",
    metricsExportInterval: "1 hour",
    tracerExportInterval: "1 hour",
    shutdownTimeout: "100 millis"
  })
  const linked = Tracer.externalSpan({
    traceId: "11111111111111111111111111111111",
    spanId: "2222222222222222"
  })
  const appMetric = Metric.counter("application_control")
  const value = { marker: "SYNTHETIC_SUCCESS_VALUE" }
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const observed = yield* Effect.logInfo("application inside handler").pipe(
        Effect.andThen(Metric.update(appMetric, 1)),
        Effect.as(value),
        Effect.withSpan("application.handler"),
        observe("execute", "handler"),
        Effect.annotateLogs("request.log", "SYNTHETIC_LOG_ANNOTATION"),
        Effect.withLogSpan("SYNTHETIC_LOG_SPAN"),
        Effect.annotateSpans("request.span", "SYNTHETIC_SPAN_ANNOTATION"),
        Effect.linkSpans(linked, { marker: "SYNTHETIC_SPAN_LINK" }),
        Effect.provideService(Metric.CurrentMetricAttributes, {
          "request.metric": "SYNTHETIC_METRIC_ATTRIBUTE"
        }),
        Effect.withSpan("application.caller")
      )
      yield* (yield* OtlpExporter.Flusher).flush
      return observed
    }).pipe(
      Effect.provide(exporter),
      Effect.provideService(HttpClient.HttpClient, transport),
      Effect.provideService(Metric.MetricRegistry, new Map()),
      Effect.provideService(References.MinimumLogLevel, "Debug")
    )
  )

  expect(result).toBe(value)
  const decoder = new TextDecoder()
  const frames = bodies.map((body) => JSON.parse(decoder.decode(body)) as SignalFrame)
  const spans = frames.flatMap(
    (frame) =>
      frame.resourceSpans?.flatMap((resource) =>
        resource.scopeSpans.flatMap((scope) => scope.spans)
      ) ?? []
  )
  const logs = frames.flatMap(
    (frame) =>
      frame.resourceLogs?.flatMap((resource) =>
        resource.scopeLogs.flatMap((scope) => scope.logRecords ?? [])
      ) ?? []
  )
  const metrics = frames.flatMap(
    (frame) =>
      frame.resourceMetrics?.flatMap((resource) =>
        resource.scopeMetrics.flatMap((scope) => scope.metrics)
      ) ?? []
  )
  const jobsSpan = spans.find((span) => span.name === "effect-jobs.execute")
  const caller = spans.find((span) => span.name === "application.caller")
  const handler = spans.find((span) => span.name === "application.handler")
  const jobsLog = logs.find(
    (log) => log.body?.stringValue === "effect-jobs operation completed"
  )
  const appLog = logs.find(
    (log) => log.body?.stringValue === "application inside handler"
  )
  const jobsMetrics = metrics.filter((metric) => metric.name.startsWith("effect_jobs_"))
  const appMetrics = metrics.filter((metric) => metric.name === "application_control")

  assert.ok(caller && jobsSpan && handler && jobsLog && appLog)
  expect(jobsSpan).toMatchObject({ parentSpanId: caller.spanId, traceId: caller.traceId })
  expect(handler).toMatchObject({
    parentSpanId: jobsSpan.spanId,
    traceId: jobsSpan.traceId
  })
  expect(jobsLog).toMatchObject({ spanId: jobsSpan.spanId, traceId: jobsSpan.traceId })
  expect(JSON.stringify(handler)).toContain("SYNTHETIC_SPAN_ANNOTATION")
  expect(JSON.stringify(handler)).toContain("SYNTHETIC_SPAN_LINK")
  expect(JSON.stringify(appLog)).toContain("SYNTHETIC_LOG_ANNOTATION")
  expect(JSON.stringify(appLog)).toContain("SYNTHETIC_LOG_SPAN")
  expect(JSON.stringify(appMetrics)).toContain("SYNTHETIC_METRIC_ATTRIBUTE")
  expect(jobsMetrics.map((metric) => metric.name)).toEqual(
    expect.arrayContaining([
      "effect_jobs_operation_total",
      "effect_jobs_operation_duration_millis"
    ])
  )
  for (const [record, canary] of [
    [jobsSpan, "SYNTHETIC_SPAN_ANNOTATION"],
    [jobsSpan, "SYNTHETIC_SPAN_LINK"],
    [jobsLog, "SYNTHETIC_LOG_ANNOTATION"],
    [jobsLog, "SYNTHETIC_LOG_SPAN"],
    [jobsMetrics, "SYNTHETIC_METRIC_ATTRIBUTE"]
  ] as const) {
    expect.soft(JSON.stringify(record)).not.toContain(canary)
  }
  for (const signal of ["resourceSpans", "resourceLogs", "resourceMetrics"] as const) {
    const records = frames.map((frame) => frame[signal] ?? []).flat()
    expect(records.length).toBeGreaterThan(0)
    for (const record of records) {
      expect(record.resource?.attributes).toContainEqual({
        key: "deployment.environment",
        value: { stringValue: "synthetic-local" }
      })
    }
  }
  expect(JSON.stringify(frames)).not.toContain(value.marker)
})
