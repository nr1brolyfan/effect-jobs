// @effect-diagnostics unstableApiUsage:off
import assert from "node:assert/strict"
import {
  Cause,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Logger,
  Metric,
  References,
  Tracer
} from "effect"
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

it.each([
  { finalizerDefects: true, outcome: "failure", kind: "mixed", count: "2" },
  { finalizerDefects: false, outcome: "interrupted", kind: "interrupted", count: "1" }
])(
  "preserves external interruption with finalizerDefects=$finalizerDefects",
  async (scenario) => {
    const defect = new Error("SYNTHETIC_FINALIZER_DEFECT")
    const ambient = { "request.id": "SYNTHETIC_INTERRUPTED_REQUEST" }
    const spans: Tracer.NativeSpan[] = []
    const logs: Array<ReturnType<typeof Logger.formatStructured.log>> = []
    const tracer = Tracer.make({
      span(options) {
        const span = new Tracer.NativeSpan(options)
        spans.push(span)
        return span
      }
    })
    const logger = Logger.make((event) => logs.push(Logger.formatStructured.log(event)))

    const { baseline, observed, interruptor, samples } = await Effect.runPromise(
      Effect.gen(function* () {
        const run = Effect.fnUntraced(function* (instrument: boolean) {
          const entered = yield* Deferred.make<number>()
          const finalizedBy: number[] = []
          const work = Effect.gen(function* () {
            expect(yield* Metric.CurrentMetricAttributes).toBe(ambient)
            yield* Deferred.succeed(entered, yield* Effect.fiberId)
            return yield* Effect.never
          }).pipe(
            Effect.onExit((exit) =>
              Effect.gen(function* () {
                assert.ok(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause))
                expect(yield* Metric.CurrentMetricAttributes).toBe(ambient)
                finalizedBy.push(yield* Effect.fiberId)
                if (scenario.finalizerDefects) {
                  return yield* Effect.die(defect)
                }
              })
            )
          )
          const fiber = yield* Effect.forkChild(
            instrument ? work.pipe(observe("execute", "handler")) : work
          )
          expect(yield* Deferred.await(entered)).toBe(fiber.id)
          yield* Fiber.interrupt(fiber)
          const exit = yield* Fiber.await(fiber)
          expect(finalizedBy).toEqual([fiber.id])
          return exit
        })

        return {
          interruptor: yield* Effect.fiberId,
          baseline: yield* run(false),
          observed: yield* run(true),
          samples: yield* Metric.snapshot
        }
      }).pipe(
        Effect.withTracer(tracer),
        Effect.provide(Logger.layer([logger])),
        Effect.provideService(References.MinimumLogLevel, "Debug"),
        Effect.provideService(Metric.MetricRegistry, new Map()),
        Effect.provideService(Metric.CurrentMetricAttributes, ambient)
      )
    )

    for (const exit of [baseline, observed]) {
      assert.ok(Exit.isFailure(exit))
      expect(Cause.interruptors(exit.cause)).toEqual(new Set([interruptor]))
      expect(exit.cause.reasons.map((reason) => reason._tag)).toEqual(
        scenario.finalizerDefects ? ["Interrupt", "Die"] : ["Interrupt"]
      )
      if (scenario.finalizerDefects) {
        expect(exit.cause.reasons.find(Cause.isDieReason)?.defect).toBe(defect)
      }
    }

    const fields = {
      "jobs.operation": "execute",
      "jobs.phase": "handler",
      "jobs.outcome": scenario.outcome,
      "jobs.result": "none",
      "jobs.cause_kind": scenario.kind,
      "jobs.reason_count_bucket": scenario.count
    }
    expect(spans).toHaveLength(1)
    const [span] = spans
    assert.ok(span?.status._tag === "Ended")
    expect(span.name).toBe("effect-jobs.execute")
    expect(span.status.exit).toEqual(Exit.void)
    expect(Object.fromEntries(span.attributes)).toEqual(fields)
    expect(logs).toHaveLength(1)
    expect(logs[0]).toMatchObject({
      message: "effect-jobs operation completed",
      annotations: fields
    })
    expect(samples).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "effect_jobs_operation_total",
          attributes: fields
        }),
        expect.objectContaining({
          id: "effect_jobs_operation_duration_millis",
          attributes: { ...fields, unit: "ms" }
        })
      ])
    )
    const recorded = JSON.stringify({ logs, samples })
    expect(recorded).not.toContain(defect.message)
    expect(recorded).not.toContain(ambient["request.id"])
  }
)
