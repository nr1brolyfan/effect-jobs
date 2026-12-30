import { assert, expect, it } from "@effect/vitest"
import * as Array from "effect/Array"
import * as Cause from "effect/Cause"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientResponse from "effect/http/HttpClientResponse"
import * as Logger from "effect/Logger"
import * as Match from "effect/Match"
import * as Metric from "effect/Metric"
import * as MutableRef from "effect/MutableRef"
import * as Otlp from "effect/observability/Otlp"
import * as OtlpExporter from "effect/observability/OtlpExporter"
import * as Option from "effect/Option"
import * as Predicate from "effect/Predicate"
import * as Record from "effect/Record"
import * as References from "effect/References"
import * as Schema from "effect/Schema"
import * as String from "effect/String"
import * as Tracer from "effect/Tracer"
import { observe } from "../../src/core/Telemetry.ts"
import { decodeFrame } from "./Otlp.ts"

const stringify = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))

it.effect("keeps ambient request metadata off owned OTLP records and preserves caller context", () =>
  Effect.gen(function* () {
    const bodies = MutableRef.make<ReadonlyArray<Uint8Array>>([])

    const transport = HttpClient.make((request) => {
      Match.value(request.body).pipe(
        Match.tag("Uint8Array", ({ body }) => MutableRef.update(bodies, Array.append(body))),
        Match.orElse(() => undefined)
      )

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

    const result = yield* Effect.gen(function* () {
      const observed = yield* Effect.logInfo("application inside handler").pipe(
        Effect.andThen(Metric.update(appMetric, 1)),
        Effect.as(value),
        Effect.withSpan("application.handler"),
        observe("Jobs.execute"),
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

    expect(result).toBe(value)
    const decoder = new TextDecoder()
    const frames = Array.map(MutableRef.get(bodies), (body) => decodeFrame(decoder.decode(body)))

    const spans = Array.flatMap(frames, (frame) =>
      Array.flatMap(frame.resourceSpans ?? [], (resource) =>
        Array.flatMap(resource.scopeSpans, (scope) => scope.spans)
      )
    )

    const logs = Array.flatMap(frames, (frame) =>
      Array.flatMap(frame.resourceLogs ?? [], (resource) =>
        Array.flatMap(resource.scopeLogs, (scope) => scope.logRecords ?? [])
      )
    )

    const metrics = Array.flatMap(frames, (frame) =>
      Array.flatMap(frame.resourceMetrics ?? [], (resource) =>
        Array.flatMap(resource.scopeMetrics, (scope) => scope.metrics)
      )
    )

    const jobsSpan = Option.getOrUndefined(Array.findFirst(spans, (span) => span.name === "Jobs.execute"))
    const caller = Option.getOrUndefined(Array.findFirst(spans, (span) => span.name === "application.caller"))

    const handler = Option.getOrUndefined(
      Array.findFirst(spans, (span) => span.name === "application.handler")
    )

    const jobsLog = Option.getOrUndefined(
      Array.findFirst(logs, (log) => log.body?.stringValue === "effect-jobs operation completed")
    )

    const appLog = Option.getOrUndefined(
      Array.findFirst(logs, (log) => log.body?.stringValue === "application inside handler")
    )

    const jobsMetrics = Array.filter(metrics, (metric) => String.startsWith(metric.name, "effect_jobs_"))
    const appMetrics = Array.filter(metrics, (metric) => metric.name === "application_control")

    assert.ok(caller && jobsSpan && handler && jobsLog && appLog)
    expect(jobsSpan).toMatchObject({ parentSpanId: caller.spanId, traceId: caller.traceId })

    expect(handler).toMatchObject({
      parentSpanId: jobsSpan.spanId,
      traceId: jobsSpan.traceId
    })

    expect(jobsLog).toMatchObject({ spanId: jobsSpan.spanId, traceId: jobsSpan.traceId })
    const handlerJson = yield* stringify(handler)
    const appLogJson = yield* stringify(appLog)
    expect(handlerJson).toContain("SYNTHETIC_SPAN_ANNOTATION")
    expect(handlerJson).toContain("SYNTHETIC_SPAN_LINK")
    expect(appLogJson).toContain("SYNTHETIC_LOG_ANNOTATION")
    expect(appLogJson).toContain("SYNTHETIC_LOG_SPAN")
    expect(yield* stringify(appMetrics)).toContain("SYNTHETIC_METRIC_ATTRIBUTE")

    expect(Array.map(jobsMetrics, (metric) => metric.name)).toEqual(
      expect.arrayContaining(["effect_jobs_operation_total", "effect_jobs_operation_duration_millis"])
    )

    yield* Effect.forEach(
      [
        [jobsSpan, "SYNTHETIC_SPAN_ANNOTATION"],
        [jobsSpan, "SYNTHETIC_SPAN_LINK"],
        [jobsLog, "SYNTHETIC_LOG_ANNOTATION"],
        [jobsLog, "SYNTHETIC_LOG_SPAN"],
        [jobsMetrics, "SYNTHETIC_METRIC_ATTRIBUTE"]
      ] as const,
      ([record, canary]) => Effect.map(stringify(record), (json) => expect.soft(json).not.toContain(canary)),
      { discard: true }
    )

    Array.forEach(["resourceSpans", "resourceLogs", "resourceMetrics"] as const, (signal) => {
      const records = Array.flatten(Array.map(frames, (frame) => frame[signal] ?? []))
      expect(records.length).toBeGreaterThan(0)

      Array.forEach(records, (record) => {
        expect(record.resource?.attributes).toContainEqual({
          key: "deployment.environment",
          value: { stringValue: "synthetic-local" }
        })
      })
    })

    expect(yield* stringify(frames)).not.toContain(value.marker)
  })
)

it.effect.each([
  { finalizerDefects: true, outcome: "failure", kind: "mixed", count: "2" },
  { finalizerDefects: false, outcome: "interrupted", kind: "interrupted", count: "1" }
])("preserves external interruption with finalizerDefects=$finalizerDefects", (scenario) =>
  Effect.gen(function* () {
    const defect = new Error("SYNTHETIC_FINALIZER_DEFECT")
    const ambient = { "request.id": "SYNTHETIC_INTERRUPTED_REQUEST" }
    const capturedSpans = MutableRef.make<ReadonlyArray<Tracer.NativeSpan>>([])
    const capturedLogs = MutableRef.make<ReadonlyArray<ReturnType<typeof Logger.formatStructured.log>>>([])

    const captureSpan: Tracer.Tracer["span"] = (options) => {
      const span = new Tracer.NativeSpan(options)
      MutableRef.update(capturedSpans, Array.append(span))

      return span
    }

    const tracer = Tracer.make({ span: captureSpan })

    const logger = Logger.make((event) =>
      MutableRef.update(capturedLogs, Array.append(Logger.formatStructured.log(event)))
    )

    const { baseline, observed, interruptor, samples } = yield* Effect.gen(function* () {
      const run = Effect.fnUntraced(function* (instrument: boolean) {
        const entered = yield* Deferred.make<number>()
        const finalizedBy = MutableRef.make<ReadonlyArray<number>>([])

        const work = Effect.gen(function* () {
          expect(yield* Metric.CurrentMetricAttributes).toBe(ambient)
          yield* Deferred.succeed(entered, yield* Effect.fiberId)

          return yield* Effect.never
        }).pipe(
          Effect.onExit((exit) =>
            Effect.gen(function* () {
              assert.ok(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause))
              expect(yield* Metric.CurrentMetricAttributes).toBe(ambient)
              MutableRef.update(finalizedBy, Array.append(yield* Effect.fiberId))

              yield* Effect.when(Effect.die(defect), Effect.succeed(scenario.finalizerDefects))
            })
          )
        )

        const fiber = yield* Effect.forkChild(
          Match.value(instrument).pipe(
            Match.when(true, () => work.pipe(observe("Jobs.execute"))),
            Match.orElse(() => work)
          )
        )

        expect(yield* Deferred.await(entered)).toBe(fiber.id)
        yield* Fiber.interrupt(fiber)
        const exit = yield* Fiber.await(fiber)
        expect(MutableRef.get(finalizedBy)).toEqual([fiber.id])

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

    Array.forEach([baseline, observed], (exit) => {
      assert.ok(Exit.isFailure(exit))
      expect(Cause.interruptors(exit.cause)).toEqual(new Set([interruptor]))

      expect(Array.map(exit.cause.reasons, (reason) => reason._tag)).toEqual(
        Match.value(scenario.finalizerDefects).pipe(
          Match.when(true, () => ["Interrupt", "Die"]),
          Match.orElse(() => ["Interrupt"])
        )
      )

      Match.value(scenario.finalizerDefects).pipe(
        Match.when(true, () => {
          expect(Option.getOrUndefined(Array.findFirst(exit.cause.reasons, Cause.isDieReason))?.defect).toBe(
            defect
          )
        }),
        Match.orElse(() => undefined)
      )
    })

    const fields = {
      "jobs.operation": "Jobs.execute",
      "jobs.outcome": scenario.outcome,
      "jobs.cause_kind": scenario.kind,
      "jobs.reason_count_bucket": scenario.count
    }

    const spans = MutableRef.get(capturedSpans)
    const logs = MutableRef.get(capturedLogs)
    expect(spans).toHaveLength(1)
    const [span] = spans
    assert.ok(span && Predicate.isTagged(span.status, "Ended"))
    expect(span.name).toBe("Jobs.execute")
    expect(span.status.exit).toEqual(Exit.void)
    expect(Record.fromEntries(span.attributes)).toEqual(fields)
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

    const recorded = yield* stringify({ logs, samples })
    expect(recorded).not.toContain(defect.message)
    expect(recorded).not.toContain(ambient["request.id"])
  })
)
