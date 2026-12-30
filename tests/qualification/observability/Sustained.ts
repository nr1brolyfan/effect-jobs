import { writeFileSync } from "node:fs"
import { createServer } from "node:http"
// Real loopback transport faults and actual Effect OTLP conversion under sustained load.
import { assert } from "chai"
import * as BoundedSink from "./BoundedSink.ts"
import * as Probe from "./Probe.ts"

const { Array, Boolean, Clock, Config, Effect, Layer, Logger, Metric, MutableRef, Ref, Schema, String } =
  Probe.effect

const { HttpBody, HttpClient, HttpClientRequest } = Probe.http
const { OtlpExporter, OtlpSerialization, OtlpTracer } = Probe.otlp
const { libraryProvenance, runJob } = Probe
const limits = BoundedSink.limits

const close = (server: ReturnType<typeof createServer>) =>
  Effect.callback<void>((resume) => {
    server.close(() => resume(Effect.void))
  })

const exercise = Effect.fnUntraced(function* (fault: string) {
  const requests = MutableRef.make(0)

  const server = createServer(() => {
    MutableRef.increment(requests)
  })

  yield* Effect.acquireRelease(
    Effect.callback<void, Error>((resume) => {
      server
        .once("error", (error) => resume(Effect.fail(error)))
        .listen(0, "127.0.0.1", () => resume(Effect.void))
    }),
    () =>
      Effect.gen(function* () {
        server.closeAllConnections()
        yield* close(server).pipe(Effect.when(Effect.succeed(fault !== "offline")))
      })
  )

  const address = server.address()
  assert(address && typeof address !== "string")
  const base = `http://127.0.0.1:${address.port}`
  yield* close(server).pipe(Effect.when(Effect.succeed(fault === "offline")))
  const calls = yield* Ref.make(0)
  const start = yield* Clock.monotonicTimeNanos

  const { result, stats, snapshot, jobResult } = yield* Effect.gen(function* () {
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
              HttpBody.uint8Array(
                new TextEncoder().encode(String.padEnd("{}", size, " ")),
                "application/json"
              )
            )
          )
        )

      yield* send(limits.itemBytes + 1)

      yield* Effect.forEach(Array.range(1, 16), () => send(limits.itemBytes), { discard: true })

      assert(sink.stats.droppedQueue > 0 && sink.stats.maxQueuedItems < limits.queueItems)
      yield* sink.flush
      const control = yield* runJob.pipe(Effect.withTracer(tracer))
      yield* (yield* OtlpExporter.Flusher).flush
      yield* sink.flush

      assert(
        Array.some(
          sink.captures,
          (frame) => String.includes(frame.body, "Jobs.execute") && String.includes(frame.body, control.id)
        )
      )

      assert(!Array.some(sink.captures, (frame) => String.includes(frame.body, "PRIVATE_")))
      const drops = sink.stats.droppedQueue

      yield* Effect.forEach(Array.range(1, limits.queueItems * 2), () => send(2), { discard: true })

      assert(sink.stats.droppedQueue > drops)
      yield* sink.flush
      const failures = sink.stats.failed
      const admitted = sink.stats.admitted

      // Source admission positive control: many unfinished owned spans cannot
      // accumulate an unbounded native exporter queue/fiber backlog.
      yield* Effect.forEach(
        Array.range(1, 128),
        () => Effect.sleep(2).pipe(Effect.withSpan("application.source-control"), Effect.withTracer(tracer)),
        { concurrency: "unbounded", discard: true }
      )

      const load = Effect.fnUntraced(function* (i: number) {
        const padding = Boolean.match(i % 2 === 0, { onTrue: () => 16_384, onFalse: () => 64 })

        yield* Ref.update(calls, Probe.effect.Number.increment).pipe(
          Effect.withSpan("application.load", { attributes: { padding: String.repeat("s", padding) } }),
          Effect.withTracer(tracer)
        )

        yield* Effect.sleep(2).pipe(Effect.when(Effect.succeed(i % 32 === 0)))
      })

      yield* Effect.forEach(Array.range(0, 1500), load, { discard: true })
      const jobResult = yield* runJob.pipe(Effect.withTracer(tracer))
      yield* Effect.forEach(Array.range(1501, 2999), load, { discard: true })
      yield* (yield* OtlpExporter.Flusher).flush
      const snapshot = yield* Metric.snapshot
      assert(jobResult)
      assert(sink.stats.admitted > admitted && sink.stats.failed > failures)

      // Return normally while exports are still backlogged. Scope shutdown has
      // its own finite drain/drop deadline and interrupts its ONE worker.
      return { result: "business-success", stats: sink.stats, snapshot, jobResult }
    }).pipe(Effect.provideService(HttpClient.HttpClient, sink.client))
  }).pipe(
    Effect.provide(Layer.mergeAll(OtlpSerialization.layerJson, OtlpExporter.layerFlusher, Logger.layer([]))),
    Effect.provideService(Metric.MetricRegistry, new Map()),
    Effect.scoped
  )

  const elapsedMillis = Number((yield* Clock.monotonicTimeNanos) - start) / 1e6
  const sourceInvocations = yield* Ref.get(calls)
  const attempts = MutableRef.get(requests)
  assert.strictEqual(result, "business-success")
  assert.strictEqual(sourceInvocations, 3000)
  assert.ok(stats.closed && stats.queuedItems === 0 && stats.queuedBytes === 0 && stats.inFlight === 0)
  assert.strictEqual(stats.sourcePending, 0, "all native frame reservations released")
  assert.strictEqual(stats.maxInFlight, 1)
  assert.strictEqual(stats.delivered, 0)
  assert.strictEqual(stats.admitted, stats.failed + stats.droppedShutdown)
  assert.ok(stats.captureBytes <= limits.captureBytes)
  assert.ok(stats.maxInFlightBytes <= limits.itemBytes)
  assert.strictEqual(stats.maxQueuedItems, limits.queueItems, "positive item-cap oracle")

  assert.strictEqual(stats.maxQueuedBytes, limits.queueBytes)

  assert.strictEqual(stats.maxSourcePending, limits.sourceRecords)
  assert.ok(stats.droppedSource > 0 && stats.droppedQueue > 0 && stats.droppedOversize >= 1)
  assert.ok(stats.failed >= 2, "multiple actual failed requests during sustained admission")

  assert.ok(
    Array.some(
      snapshot,
      (metric) =>
        metric.id === "synthetic_telemetry_admission_total" &&
        metric.type === "Counter" &&
        metric.state.count > 0 &&
        metric.attributes?.["outcome"] === "queue-overflow"
    )
  )

  yield* Effect.sync(() => {
    assert.ok(attempts >= 2)
    assert.ok(stats.droppedShutdown > 0)
  }).pipe(Effect.when(Effect.succeed(fault === "slow")))

  assert.ok(elapsedMillis < 15000, "finite total workload and bounded shutdown")

  return {
    fault,
    status: "PASS",
    business: result,
    jobResult,
    sourceInvocations,
    serverAttempts: attempts,
    elapsedMillis,
    stats,
    admissionMetrics: Array.filter(snapshot, (metric) => String.startsWith(metric.id, "synthetic_telemetry_"))
  }
})

const main = Effect.gen(function* () {
  const path = yield* Config.String("OBS_RECEIPT")
  assert(path)
  const cases = yield* Effect.forEach(["slow", "offline"], (fault) => Effect.scoped(exercise(fault)))
  assert.strictEqual(cases.length, 2)

  const report = {
    library: libraryProvenance,
    runtime: process.version,
    bun: process.versions["bun"],
    limits,
    cases,
    status: "PASS"
  }

  const body = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown, { space: 2 }))(report)
  writeFileSync(path, body)
})

// oxlint-disable-next-line effect-jobs/no-run-effect -- Run the isolated consumer once at its CLI boundary.
const completion = Effect.runPromise(main)

// oxlint-disable-next-line effect-jobs/no-await -- Standalone Node and Bun entry point must wait for server cleanup and propagate failures.
await completion
