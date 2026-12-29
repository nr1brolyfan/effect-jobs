// Real loopback transport faults and actual Effect OTLP conversion under sustained load.
import assert from "node:assert/strict"
import { writeFileSync } from "node:fs"
import { createServer } from "node:http"
import * as BoundedSink from "./BoundedSink.ts"
import * as Probe from "./Probe.ts"
const { Effect, Layer, Logger, Metric } = Probe.effect
const { HttpBody, HttpClient, HttpClientRequest } = Probe.http
const { OtlpExporter, OtlpSerialization, OtlpTracer } = Probe.otlp
const { libraryProvenance, runJob } = Probe
assert(process.env["OBS_RECEIPT"])

const limits = BoundedSink.limits

const cases: unknown[] = []

const report = {
  library: libraryProvenance,
  runtime: process.version,
  bun: process.versions["bun"],
  limits,
  cases
}

for (const fault of ["slow", "offline"]) {
  let attempts = 0

  const server = createServer(() => {
    attempts++
  })

  await new Promise<void>((ok, reject) => server.once("error", reject).listen(0, "127.0.0.1", ok))
  const address = server.address()
  assert(address && typeof address !== "string")
  const base = `http://127.0.0.1:${address.port}`

  if (fault === "offline") {
    await new Promise((ok) => server.close(ok))
  }

  let sourceInvocations = 0
  let afterClose
  const start = performance.now()

  try {
    const { result, stats, snapshot, jobResult } = await Effect.runPromise(
      Effect.gen(function* () {
        const sink = yield* BoundedSink.make({
          traces: `${base}/v1/traces`,
          logs: `${base}/v1/logs`,
          metrics: `${base}/v1/metrics`
        })

        return yield* Effect.gen(function* () {
          const host = yield* OtlpTracer.make({
            url: `${base}/v1/traces`,
            resource: { serviceName: "synthetic-load", serviceVersion: "test" },
            maxBatchSize: 1,
            exportInterval: "1 hour",
            shutdownTimeout: "100 millis"
          })

          const tracer = sink.tracer(host)

          // Exercise byte rejection while the queue still has spare item capacity.
          const send = (size: number) =>
            sink.client.execute(
              HttpClientRequest.post(`${base}/v1/metrics`).pipe(
                HttpClientRequest.setBody(
                  HttpBody.uint8Array(new TextEncoder().encode("{}".padEnd(size)), "application/json")
                )
              )
            )

          yield* send(limits.itemBytes + 1)

          for (let i = 0; i < 16; i++) {
            yield* send(limits.itemBytes)
          }

          assert(sink.stats.droppedQueue > 0 && sink.stats.maxQueuedItems < limits.queueItems)
          yield* sink.flush
          const control = yield* runJob.pipe(Effect.withTracer(tracer))
          yield* (yield* OtlpExporter.Flusher).flush
          yield* sink.flush

          assert(
            sink.captures.some(
              (frame) => frame.body.includes("Jobs.execute") && frame.body.includes(control.id)
            )
          )

          assert(!sink.captures.some((frame) => frame.body.includes("PRIVATE_")))
          const drops = sink.stats.droppedQueue

          for (let i = 0; i < limits.queueItems * 2; i++) {
            yield* send(2)
          }

          assert(sink.stats.droppedQueue > drops)
          yield* sink.flush
          const failures = sink.stats.failed
          const admitted = sink.stats.admitted

          // Source admission positive control: many unfinished owned spans cannot
          // accumulate an unbounded native exporter queue/fiber backlog.
          yield* Effect.forEach(
            Array.from({ length: 128 }),
            () =>
              Effect.sleep(2).pipe(Effect.withSpan("application.source-control"), Effect.withTracer(tracer)),
            { concurrency: "unbounded", discard: true }
          )

          let jobResult

          for (let i = 0; i < 3000; i++) {
            yield* Effect.sync(() => {
              sourceInvocations++
            }).pipe(
              Effect.withSpan("application.load", {
                attributes: {
                  padding: "s".repeat(i % 2 === 0 ? 16_384 : 64)
                }
              }),
              Effect.withTracer(tracer)
            )

            if (i === 1500) {
              jobResult = yield* runJob.pipe(Effect.withTracer(tracer))
            }

            if (i % 32 === 0) {
              yield* Effect.sleep(2)
            }
          }

          yield* (yield* OtlpExporter.Flusher).flush
          const snapshot = yield* Metric.snapshot
          assert(jobResult)
          assert(sink.stats.admitted > admitted && sink.stats.failed > failures)

          // Return normally while exports are still backlogged. Scope shutdown has
          // its own finite drain/drop deadline and interrupts its ONE worker.
          return { result: "business-success", stats: sink.stats, snapshot, jobResult }
        }).pipe(Effect.provideService(HttpClient.HttpClient, sink.client))
      }).pipe(
        Effect.provide(
          Layer.mergeAll(OtlpSerialization.layerJson, OtlpExporter.layerFlusher, Logger.layer([]))
        ),
        Effect.provideService(Metric.MetricRegistry, new Map()),
        Effect.scoped
      )
    )

    afterClose = performance.now()
    assert.equal(result, "business-success")
    assert.equal(sourceInvocations, 3000)
    assert.ok(stats.closed && stats.queuedItems === 0 && stats.queuedBytes === 0 && stats.inFlight === 0)
    assert.equal(stats.sourcePending, 0, "all native frame reservations released")
    assert.equal(stats.maxInFlight, 1)
    assert.equal(stats.delivered, 0)
    assert.equal(stats.admitted, stats.failed + stats.droppedShutdown)
    assert.ok(stats.captureBytes <= limits.captureBytes)
    assert.ok(stats.maxInFlightBytes <= limits.itemBytes)
    assert.equal(stats.maxQueuedItems, limits.queueItems, "positive item-cap oracle")

    assert.equal(stats.maxQueuedBytes, limits.queueBytes)

    assert.equal(stats.maxSourcePending, limits.sourceRecords)
    assert.ok(stats.droppedSource > 0 && stats.droppedQueue > 0 && stats.droppedOversize >= 1)
    assert.ok(stats.failed >= 2, "multiple actual failed requests during sustained admission")

    assert.ok(
      snapshot.some(
        (metric) =>
          metric.id === "synthetic_telemetry_admission_total" &&
          metric.type === "Counter" &&
          metric.state.count > 0 &&
          metric.attributes?.["outcome"] === "queue-overflow"
      )
    )

    if (fault === "slow") {
      assert.ok(attempts >= 2)
      assert.ok(stats.droppedShutdown > 0)
    }

    assert.ok(afterClose - start < 15000, "finite total workload and bounded shutdown")

    report.cases.push({
      fault,
      status: "PASS",
      business: result,
      jobResult,
      sourceInvocations,
      serverAttempts: attempts,
      elapsedMillis: afterClose - start,
      stats,
      admissionMetrics: snapshot.filter((metric) => metric.id.startsWith("synthetic_telemetry_"))
    })
  } finally {
    server.closeAllConnections()

    if (fault !== "offline") {
      await new Promise((ok) => server.close(ok))
    }
  }
}

assert.equal(report.cases.length, 2)
writeFileSync(process.env["OBS_RECEIPT"], JSON.stringify({ ...report, status: "PASS" }, null, 2))
