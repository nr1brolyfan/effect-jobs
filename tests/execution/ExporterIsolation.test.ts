// Actual OTLP exporter with local synthetic transport faults; no external calls.
// @effect-diagnostics unstableApiUsage:off
import assert from "node:assert/strict"
import { once } from "node:events"
import { createServer } from "node:http"
import { it } from "@effect/vitest"
import { Cause, Effect, Exit, Layer, Logger, Metric, Option, References } from "effect"
import { FetchHttpClient, HttpClient } from "effect/http"
import { OtlpExporter, OtlpSerialization, OtlpTracer } from "effect/observability"
import { observe } from "../../src/core/Telemetry.js"
import { decodeTrace } from "./Otlp.js"

const assertJobExport = (body: string) => {
  const trace = decodeTrace(body)
  const spans = trace.resourceSpans.flatMap((resource) => resource.scopeSpans.flatMap((scope) => scope.spans))

  assert.deepEqual(
    spans.map((span) => span.name),
    ["Jobs.execute"]
  )
}

for (const mode of ["accepted", "rejected", "slow", "disconnected", "unrelated"] as const) {
  it.live(`collector ${mode} does not change job result; finite flush/shutdown`, () =>
    Effect.gen(function* () {
      const received: Array<{
        method: string | undefined
        url: string | undefined
        body: string
      }> = []

      const statuses: number[] = []
      const errors: string[] = []
      let attempts = 0
      let interrupted = 0

      const server = createServer((request, response) => {
        request.setEncoding("utf8")
        let body = ""

        request.on("data", (chunk: string) => {
          body += chunk
        })

        request.on("end", () => {
          received.push({ method: request.method, url: request.url, body })

          if (mode === "disconnected") {
            request.socket.destroy()
          } else if (mode !== "slow") {
            response.writeHead(mode === "rejected" ? 400 : 200).end()
          }
        })
      })

      yield* Effect.acquireRelease(
        Effect.promise(() => once(server.listen(0, "127.0.0.1"), "listening")),
        () =>
          Effect.promise(
            () =>
              new Promise<void>((resolve, reject) => {
                server.close((error) => (error ? reject(error) : resolve()))
                server.closeAllConnections()
              })
          )
      )

      const transport = Layer.effect(
        HttpClient.HttpClient,
        Effect.gen(function* () {
          const client = yield* HttpClient.HttpClient

          return client.pipe(
            HttpClient.tapRequest(() =>
              Effect.sync(() => {
                attempts++
              })
            ),
            HttpClient.tap((response) => Effect.sync(() => statuses.push(response.status))),
            HttpClient.tapError((error) => Effect.sync(() => errors.push(error.reason._tag))),
            HttpClient.transformResponse(
              Effect.onInterrupt(() =>
                Effect.sync(() => {
                  interrupted++
                })
              )
            )
          )
        })
      ).pipe(Layer.provide(FetchHttpClient.layer))

      const started = performance.now()

      const address = server.address()
      assert.ok(address !== null && typeof address !== "string")

      const { result, flush } = yield* Effect.gen(function* () {
        const tracer = yield* OtlpTracer.make({
          url: `http://127.0.0.1:${address.port}/v1/traces`,
          resource: { serviceName: "synthetic", serviceVersion: "test" },
          exportInterval: "1 hour",
          maxBatchSize: 128,
          shutdownTimeout: "500 millis"
        })

        const work = Effect.succeed(42)

        const result = yield* work.pipe(
          mode === "unrelated" ? Effect.withSpan("application.unrelated") : observe("Jobs.execute"),
          Effect.withTracer(tracer)
        )

        assert.equal(attempts, 0, "job completes before export begins")

        // A disconnected collector triggers a transport retry after one second.
        // A manual 500 ms wait followed by 500 ms of shutdown races that retry.
        // Exercise the bounded shutdown flush alone for both transport faults.
        const flush =
          mode === "slow" || mode === "disconnected"
            ? undefined
            : yield* (yield* OtlpExporter.Flusher).flush.pipe(Effect.timeoutOption("500 millis"))

        return { result, flush }
      }).pipe(
        Effect.provide(
          Layer.mergeAll(OtlpSerialization.layerJson, OtlpExporter.layerFlusher, Logger.layer([]), transport)
        ),
        Effect.scoped
      )

      assert.equal(result, 42)
      assert.equal(attempts, 1)
      assert.equal(received.length, 1)
      const [request] = received
      assert.ok(request)
      assert.equal(request.method, "POST")
      assert.equal(request.url, "/v1/traces")

      if (mode === "unrelated") {
        // The old attempt counter and business result pass with unrelated telemetry.
        assert.throws(() => assertJobExport(request.body), assert.AssertionError)
      } else {
        assertJobExport(request.body)
      }

      assert.deepEqual(
        statuses,
        mode === "slow" || mode === "disconnected" ? [] : [mode === "rejected" ? 400 : 200]
      )

      assert.deepEqual(errors, mode === "disconnected" ? ["TransportError"] : [])
      assert.equal(interrupted, mode === "slow" ? 1 : 0)

      if (mode === "accepted" || mode === "rejected" || mode === "unrelated") {
        assert.ok(flush && Option.isSome(flush))
      }

      assert.ok(performance.now() - started < 2500, "bounded finite workload/shutdown")
    })
  )
}

it.effect("metrics survive disabled tracing/logs; synchronous sink defects remain defects", () =>
  Effect.gen(function* () {
    const samples = yield* Effect.gen(function* () {
      yield* Effect.void.pipe(observe("Jobs.execute"), Effect.withTracerEnabled(false))

      return yield* Metric.snapshot
    }).pipe(
      Effect.provideService(Metric.MetricRegistry, new Map()),
      Effect.provideService(References.MinimumLogLevel, "None")
    )

    assert.ok(
      samples.some(
        (metric) =>
          metric.id === "effect_jobs_operation_total" && metric.type === "Counter" && metric.state.count === 1
      )
    )

    const defect = new Error("SYNTHETIC_SYNC_SINK_DEFECT")

    const logger = Logger.make(() => {
      throw defect
    })

    const exit = yield* Effect.exit(
      Effect.void.pipe(
        observe("Jobs.execute"),
        Effect.provide(Logger.layer([logger])),
        Effect.provideService(References.MinimumLogLevel, "Debug")
      )
    )

    const assertSinkDefect = (candidate: Exit.Exit<unknown, unknown>) => {
      assert.ok(Exit.isFailure(candidate))
      assert.equal(candidate.cause.reasons.length, 1)
      const [reason] = candidate.cause.reasons
      assert.ok(reason && Cause.isDieReason(reason))
      assert.equal(reason.defect, defect)
    }

    assertSinkDefect(exit)

    const unrelatedFailure = yield* Effect.exit(
      Effect.fail("SYNTHETIC_BUSINESS_FAILURE").pipe(
        observe("Jobs.execute"),
        Effect.provide(Logger.layer([]))
      )
    )

    assert.equal(unrelatedFailure._tag, "Failure")
    assert.throws(() => assertSinkDefect(unrelatedFailure), assert.AssertionError)
  })
)
