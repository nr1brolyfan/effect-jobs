import { once } from "node:events"
import { writeFileSync } from "node:fs"
import { createServer, type IncomingMessage } from "node:http"
import { assert } from "chai"
import * as BoundedSink from "./BoundedSink.ts"
import * as Probe from "./Probe.ts"

const {
  Array: Arr,
  Config,
  Data,
  Option,
  Ref,
  Stream,
  String: Str,
  Effect,
  Layer,
  Logger,
  Metric,
  References,
  Schema
} = Probe.effect

const { HttpClient } = Probe.http
const { OtlpExporter, OtlpLogger, OtlpMetrics, OtlpSerialization, OtlpTracer } = Probe.otlp
const { limits } = BoundedSink
type Frame = { url: string; body: string }
const capture = Ref.makeUnsafe({ bytes: 0, received: Arr.empty<Frame>() })
class RequestReadFailed extends Data.TaggedError("RequestReadFailed")<{ readonly cause: unknown }> {}

const collect = Effect.fnUntraced(function* (request: IncomingMessage) {
  assert.strictEqual(request.method, "POST")
  assert.strictEqual(request.headers["content-type"], "application/json")
  const path = request.url
  assert(path && /^\/v1\/(traces|logs|metrics)$/.test(path))

  const { length, chunks } = yield* Stream.fromAsyncIterable<unknown, RequestReadFailed>(
    request,
    (cause) => new RequestReadFailed({ cause })
  ).pipe(
    Stream.runFold(
      () => ({ length: 0, chunks: Arr.empty<Buffer>() }),
      (state, chunk) => {
        assert(Buffer.isBuffer(chunk))
        const length = state.length + chunk.length
        assert(length <= limits.itemBytes)

        return { length, chunks: Arr.append(state.chunks, chunk) }
      }
    )
  )

  yield* Ref.update(capture, (state) => {
    const bytes = state.bytes + length
    assert(bytes <= limits.captureBytes && state.received.length < limits.captureItems)

    return {
      bytes,
      received: Arr.append(state.received, {
        url: `${baseUrl()}${path}`,
        body: Buffer.concat(chunks).toString("utf8")
      })
    }
  })
})

const server = createServer((request, response) => {
  // oxlint-disable-next-line effect-jobs/no-run-effect -- Each native HTTP callback starts its own request fiber.
  Effect.runFork(
    collect(request).pipe(
      Effect.matchCause({
        onSuccess: () => response.writeHead(200, { "content-type": "application/json" }).end("{}"),
        onFailure: () => response.writeHead(400).end()
      })
    )
  )
})

const baseUrl = (): string => {
  const address = server.address()
  assert(address && typeof address !== "string")

  return `http://127.0.0.1:${address.port}`
}

const close = Effect.promise(() => {
  const closed = once(server, "close")
  server.close()
  server.closeAllConnections()

  return closed
})

const attribute = Schema.Struct({
  key: Schema.String,
  value: Schema.Struct({
    stringValue: Schema.String.pipe(Schema.optionalKey)
  })
})

type Span = typeof Span.Type

const Span = Schema.Struct({
  name: Schema.String,
  traceId: Schema.String,
  spanId: Schema.String,
  events: Schema.Array(Schema.Struct({ name: Schema.String })),
  attributes: Schema.Array(attribute)
})

const log = Schema.Struct({
  body: Schema.Struct({ stringValue: Schema.String }),
  traceId: Schema.String,
  spanId: Schema.String
})

const points = Schema.Struct({ dataPoints: Schema.Array(Schema.Struct({ asDouble: Schema.Number })) })

const metric = Schema.Struct({
  name: Schema.String,
  unit: Schema.String.pipe(Schema.optionalKey),
  sum: points.pipe(Schema.optionalKey),
  gauge: points.pipe(Schema.optionalKey),
  histogram: Schema.Struct({ dataPoints: Schema.Array(Schema.Unknown) }).pipe(Schema.optionalKey)
})

const traces = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      resourceSpans: Schema.Array(
        Schema.Struct({ scopeSpans: Schema.Array(Schema.Struct({ spans: Schema.Array(Span) })) })
      )
    })
  )
)

const logs = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      resourceLogs: Schema.Array(
        Schema.Struct({ scopeLogs: Schema.Array(Schema.Struct({ logRecords: Schema.Array(log) })) })
      )
    })
  )
)

const metrics = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      resourceMetrics: Schema.Array(
        Schema.Struct({ scopeMetrics: Schema.Array(Schema.Struct({ metrics: Schema.Array(metric) })) })
      )
    })
  )
)

const main = Effect.gen(function* () {
  const receipt = yield* Config.schema(Schema.String, "OBS_RECEIPT")
  assert(receipt)
  yield* Effect.promise(() => once(server.listen(0, "127.0.0.1"), "listening"))
  const base = baseUrl()
  const urls = { traces: `${base}/v1/traces`, logs: `${base}/v1/logs`, metrics: `${base}/v1/metrics` }

  const program = Effect.gen(function* () {
    const sink = yield* BoundedSink.make(urls)

    const job = yield* Effect.gen(function* () {
      const options = {
        resource: { serviceName: "jobs-synthetic", serviceVersion: "test" },
        exportInterval: "1 hour",
        shutdownTimeout: "500 millis",
        maxBatchSize: 1
      } as const

      const tracer = sink.tracer(yield* OtlpTracer.make({ ...options, url: urls.traces }))
      const logger = sink.logger(yield* OtlpLogger.make({ ...options, url: urls.logs }))
      yield* OtlpMetrics.make({ ...options, url: urls.metrics })

      const result = yield* Effect.gen(function* () {
        const job = yield* Probe.runJob

        // Positive control: the application still owns its own failing span.
        yield* Effect.die(new Error("APPLICATION_CONTROL")).pipe(
          Effect.withSpan("application.positive"),
          Effect.exit
        )

        return job
      }).pipe(Effect.withTracer(tracer), Effect.provide(Logger.layer([logger, Logger.tracerLogger])))

      yield* (yield* OtlpExporter.Flusher).flush

      return result
    }).pipe(Effect.provideService(HttpClient.HttpClient, sink.client), Effect.scoped)

    yield* sink.flush.pipe(Effect.timeout(5000))

    return { job, sink }
  }).pipe(
    Effect.provide(Layer.merge(OtlpExporter.layerFlusher, OtlpSerialization.layerJson)),
    Effect.provideService(Metric.MetricRegistry, new Map()),
    Effect.provideService(References.MinimumLogLevel, "Debug"),
    Effect.scoped
  )

  const { job, sink } = yield* program.pipe(Effect.ensuring(close))
  const { received } = yield* Ref.get(capture)
  assert.deepEqual(received, sink.captures)
  assert.strictEqual(sink.stats.admitted, received.length)
  assert.strictEqual(sink.stats.delivered, received.length)
  assert.strictEqual(sink.stats.sourcePending, 0)
  assert.strictEqual(sink.stats.droppedSource + sink.stats.droppedQueue + sink.stats.droppedOversize, 0)

  assert.deepEqual(
    sink.accepted,
    Arr.map(received, (frame) => ({ url: frame.url, status: 200 }))
  )

  assert(
    !Str.includes(yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(received), "PRIVATE_")
  )

  const frames = (url: string) =>
    Arr.map(
      Arr.filter(received, (frame) => frame.url === url),
      (frame) => frame.body
    )

  const spans = Arr.flatMap(yield* Effect.forEach(frames(urls.traces), (body) => traces(body)), (frame) =>
    Arr.flatMap(frame.resourceSpans, (r) => Arr.flatMap(r.scopeSpans, (s) => s.spans))
  )

  const records = Arr.flatMap(yield* Effect.forEach(frames(urls.logs), (body) => logs(body)), (frame) =>
    Arr.flatMap(frame.resourceLogs, (r) => Arr.flatMap(r.scopeLogs, (s) => s.logRecords))
  )

  const samples = Arr.flatMap(yield* Effect.forEach(frames(urls.metrics), (body) => metrics(body)), (frame) =>
    Arr.flatMap(frame.resourceMetrics, (r) => Arr.flatMap(r.scopeMetrics, (s) => s.metrics))
  )

  const field = (item: Span, key: string) =>
    Option.getOrUndefined(Arr.findFirst(item.attributes, (entry) => entry.key === key))?.value.stringValue

  const execution = Option.getOrUndefined(Arr.findFirst(spans, (item) => item.name === "Jobs.execute"))
  assert(execution)
  assert.strictEqual(field(execution, "job.id"), job.id)
  assert.strictEqual(field(execution, "job.state"), job.state)
  assert(Arr.some(spans, (item) => item.name === "Jobs.submit" && field(item, "job.mode") === "joined"))

  assert(
    Arr.some(spans, (item) => item.name === "Jobs.transaction" && field(item, "jobs.outcome") === "failure")
  )

  assert(Arr.some(spans, (item) => item.name === "Jobs.operate"))
  assert(Arr.some(frames(urls.traces), (body) => Str.includes(body, "APPLICATION_CONTROL")))

  Arr.forEach(
    Arr.filter(spans, (item) => Str.startsWith(item.name, "Jobs.")),
    (span) => {
      assert.deepEqual(
        Arr.map(span.events, (event) => event.name),
        ["effect-jobs operation completed"]
      )
    }
  )

  assert(
    Arr.some(
      records,
      (entry) =>
        entry.body.stringValue === "effect-jobs operation completed" &&
        entry.spanId === execution.spanId &&
        entry.traceId === execution.traceId
    )
  )

  assert(!Arr.some(frames(urls.metrics), (body) => Str.includes(body, job.id)))

  const sample = (name: string) =>
    Option.getOrUndefined(Arr.findFirst(samples, (item) => item.name === `effect_jobs_${name}`))

  Arr.forEach(
    [
      ["queue_depth", 1],
      ["diagnostics_saturated", 0],
      ["diagnostics_observed_at_millis", job.observedAt]
    ] as const,
    ([name, value]) => assert.strictEqual(sample(name)?.gauge?.dataPoints[0]?.asDouble, value)
  )

  assert.strictEqual(sample("diagnostics_observed_at_millis")?.unit, "ms")

  Arr.forEach(
    [
      ["claims_total", 1],
      ["settlements_total", 1],
      ["execution_in_flight", 0]
    ] as const,
    ([name, value]) => assert.strictEqual(sample(name)?.sum?.dataPoints[0]?.asDouble, value)
  )

  Arr.forEach(["operation_duration", "queue_latency", "slot_wait"], (name) => {
    assert(
      Arr.some(
        samples,
        (item) =>
          item.name === `effect_jobs_${name}_millis` &&
          item.unit === "ms" &&
          (item.histogram?.dataPoints.length ?? 0) > 0
      )
    )
  })

  writeFileSync(
    receipt,
    yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown, { space: 2 }))({
      status: "PASS",
      library: Probe.libraryProvenance,
      runtime: process.version,
      bun: process.versions["bun"],
      job,
      received,
      accepted: sink.accepted,
      stats: sink.stats,
      limits
    })
  )
})

// oxlint-disable-next-line effect-jobs/no-run-effect -- Standalone Node/Bun qualification process owns the runtime.
const completion = Effect.runPromise(main)

// oxlint-disable-next-line effect-jobs/no-await -- Keep module evaluation pending through server shutdown and propagate probe failures.
await completion
