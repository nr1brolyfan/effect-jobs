import assert from "node:assert/strict"
import { once } from "node:events"
import { writeFileSync } from "node:fs"
import { createServer, type IncomingMessage } from "node:http"
import * as BoundedSink from "./BoundedSink.ts"
import * as Probe from "./Probe.ts"

const { Effect, Layer, Logger, Metric, References, Schema } = Probe.effect
const { HttpClient } = Probe.http
const { OtlpExporter, OtlpLogger, OtlpMetrics, OtlpSerialization, OtlpTracer } = Probe.otlp
const { limits } = BoundedSink
assert(process.env["OBS_RECEIPT"])

// Store the actual wire bytes independently of the sink's local admission receipts.
const received: Array<{ url: string; body: string }> = []
let bytes = 0

const collect = async (request: IncomingMessage) => {
  assert.equal(request.method, "POST")
  assert.equal(request.headers["content-type"], "application/json")
  assert(request.url && /^\/v1\/(traces|logs|metrics)$/.test(request.url))
  const chunks: Buffer[] = []
  let length = 0

  for await (const chunk of request) {
    assert(Buffer.isBuffer(chunk))
    length += chunk.length
    assert(length <= limits.itemBytes)
    chunks.push(chunk)
  }

  bytes += length
  assert(bytes <= limits.captureBytes && received.length < limits.captureItems)
  received.push({ url: `${base}${request.url}`, body: Buffer.concat(chunks).toString("utf8") })
}

const server = createServer((request, response) => {
  collect(request).then(
    () => response.writeHead(200, { "content-type": "application/json" }).end("{}"),
    () => response.writeHead(400).end()
  )
})

await once(server.listen(0, "127.0.0.1"), "listening")
const address = server.address()
assert(address && typeof address !== "string")
const base = `http://127.0.0.1:${address.port}`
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

const { job, sink } = await Effect.runPromise(
  program.pipe(
    Effect.ensuring(
      Effect.promise(async () => {
        const closed = once(server, "close")
        server.close()
        server.closeAllConnections()
        await closed
      })
    )
  )
)

assert.deepEqual(received, sink.captures)
assert.equal(sink.stats.admitted, received.length)
assert.equal(sink.stats.delivered, received.length)
assert.equal(sink.stats.sourcePending, 0)
assert.equal(sink.stats.droppedSource + sink.stats.droppedQueue + sink.stats.droppedOversize, 0)

assert.deepEqual(
  sink.accepted,
  received.map((frame) => ({ url: frame.url, status: 200 }))
)

assert(!JSON.stringify(received).includes("PRIVATE_"))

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

const traces = Schema.decodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      resourceSpans: Schema.Array(
        Schema.Struct({ scopeSpans: Schema.Array(Schema.Struct({ spans: Schema.Array(Span) })) })
      )
    })
  )
)

const logs = Schema.decodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      resourceLogs: Schema.Array(
        Schema.Struct({ scopeLogs: Schema.Array(Schema.Struct({ logRecords: Schema.Array(log) })) })
      )
    })
  )
)

const metrics = Schema.decodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      resourceMetrics: Schema.Array(
        Schema.Struct({ scopeMetrics: Schema.Array(Schema.Struct({ metrics: Schema.Array(metric) })) })
      )
    })
  )
)

const frames = (url: string) => received.filter((frame) => frame.url === url).map((frame) => frame.body)

const spans = frames(urls.traces).flatMap((body) =>
  traces(body).resourceSpans.flatMap((resource) => resource.scopeSpans.flatMap((scope) => scope.spans))
)

const records = frames(urls.logs).flatMap((body) =>
  logs(body).resourceLogs.flatMap((resource) => resource.scopeLogs.flatMap((scope) => scope.logRecords))
)

const samples = frames(urls.metrics).flatMap((body) =>
  metrics(body).resourceMetrics.flatMap((resource) => resource.scopeMetrics.flatMap((scope) => scope.metrics))
)

const field = (item: Span, key: string) =>
  item.attributes.find((entry) => entry.key === key)?.value.stringValue

const execution = spans.find((item) => item.name === "Jobs.execute")
assert(execution)
assert.equal(field(execution, "job.id"), job.id)
assert.equal(field(execution, "job.state"), job.state)
assert(spans.some((item) => item.name === "Jobs.submit" && field(item, "job.mode") === "joined"))
assert(spans.some((item) => item.name === "Jobs.transaction" && field(item, "jobs.outcome") === "failure"))
assert(spans.some((item) => item.name === "Jobs.operate"))
assert(frames(urls.traces).some((body) => body.includes("APPLICATION_CONTROL")))

for (const span of spans.filter((item) => item.name.startsWith("Jobs."))) {
  assert.deepEqual(
    span.events.map((event) => event.name),
    ["effect-jobs operation completed"]
  )
}

assert(
  records.some(
    (entry) =>
      entry.body.stringValue === "effect-jobs operation completed" &&
      entry.spanId === execution.spanId &&
      entry.traceId === execution.traceId
  )
)

assert(!frames(urls.metrics).some((body) => body.includes(job.id)))

for (const [name, value] of [
  ["queue_depth", 1],
  ["diagnostics_saturated", 0],
  ["diagnostics_observed_at_millis", job.observedAt]
] as const) {
  const sample = samples.find((item) => item.name === `effect_jobs_${name}`)
  assert.equal(sample?.gauge?.dataPoints[0]?.asDouble, value)

  if (name === "diagnostics_observed_at_millis") {
    assert.equal(sample.unit, "ms")
  }
}

for (const name of ["claims_total", "settlements_total", "execution_in_flight"]) {
  const sample = samples.find((item) => item.name === `effect_jobs_${name}`)
  assert.equal(sample?.sum?.dataPoints[0]?.asDouble, name === "execution_in_flight" ? 0 : 1)
}

for (const name of ["operation_duration", "queue_latency", "slot_wait"]) {
  assert(
    samples.some(
      (item) =>
        item.name === `effect_jobs_${name}_millis` && item.unit === "ms" && item.histogram?.dataPoints.length
    )
  )
}

writeFileSync(
  process.env["OBS_RECEIPT"],
  JSON.stringify(
    {
      status: "PASS",
      library: Probe.libraryProvenance,
      runtime: process.version,
      bun: process.versions["bun"],
      job,
      received,
      accepted: sink.accepted,
      stats: sink.stats,
      limits
    },
    null,
    2
  )
)
