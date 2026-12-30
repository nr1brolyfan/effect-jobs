// Actual OTLP exporter with local synthetic transport faults; no external calls.

import { once } from "node:events"
import { createServer } from "node:http"
import { assert, chai, expect, it } from "@effect/vitest"
import * as Array from "effect/Array"
import * as Boolean from "effect/Boolean"
import * as Cause from "effect/Cause"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import * as HttpClient from "effect/http/HttpClient"
import * as Layer from "effect/Layer"
import * as Logger from "effect/Logger"
import * as Match from "effect/Match"
import * as Metric from "effect/Metric"
import * as MutableRef from "effect/MutableRef"
import * as OtlpExporter from "effect/observability/OtlpExporter"
import * as OtlpSerialization from "effect/observability/OtlpSerialization"
import * as OtlpTracer from "effect/observability/OtlpTracer"
import * as Option from "effect/Option"
import * as References from "effect/References"
import { observe } from "../../src/core/Telemetry.js"
import { decodeTrace } from "./Otlp.js"

const assertJobExport = (body: string) => {
  const trace = decodeTrace(body)

  const spans = Array.flatMap(trace.resourceSpans, (resource) =>
    Array.flatMap(resource.scopeSpans, (scope) => scope.spans)
  )

  expect(Array.map(spans, (span) => span.name)).toStrictEqual(["Jobs.execute"])
}

const cases = [
  { mode: "accepted", status: 200, manual: true },
  { mode: "rejected", status: 400, manual: true },
  { mode: "slow", status: undefined, manual: false },
  { mode: "disconnected", status: undefined, manual: false },
  { mode: "unrelated", status: 200, manual: true }
] as const

Array.forEach(cases, ({ mode, status, manual }) => {
  it.live(`collector ${mode} does not change job result; finite flush/shutdown`, () =>
    Effect.gen(function* () {
      const received = MutableRef.make<
        Array<{
          method: string | undefined
          url: string | undefined
          body: string
        }>
      >([])

      const statuses = MutableRef.make<number[]>([])
      const errors = MutableRef.make<string[]>([])
      const attempts = MutableRef.make(0)
      const interrupted = MutableRef.make(0)

      const server = createServer((request, response) => {
        request.setEncoding("utf8")
        const body = MutableRef.make("")

        request.on("data", (chunk: string) => {
          MutableRef.update(body, (text) => text + chunk)
        })

        request.on("end", () => {
          MutableRef.update(received, (requests) =>
            Array.append(requests, {
              method: request.method,
              url: request.url,
              body: MutableRef.get(body)
            })
          )

          Match.value(mode).pipe(
            Match.when("disconnected", () => request.socket.destroy()),
            Match.when("slow", () => undefined),
            Match.orElse(() => {
              assert.isDefined(status)
              response.writeHead(status).end()
            })
          )
        })
      })

      yield* Effect.acquireRelease(
        Effect.promise(() => once(server.listen(0, "127.0.0.1"), "listening")),
        () =>
          Effect.callback<void>((resume) => {
            server.close((error) =>
              resume(
                Option.match(Option.fromNullishOr(error), {
                  onNone: () => Effect.void,
                  onSome: Effect.die
                })
              )
            )

            server.closeAllConnections()
          })
      )

      const transport = Layer.effect(
        HttpClient.HttpClient,
        Effect.gen(function* () {
          const client = yield* HttpClient.HttpClient

          return client.pipe(
            HttpClient.tapRequest(() =>
              Effect.sync(() => {
                MutableRef.increment(attempts)
              })
            ),
            HttpClient.tap((response) =>
              Effect.sync(() =>
                MutableRef.update(statuses, (values) => Array.append(values, response.status))
              )
            ),
            HttpClient.tapError((error) =>
              Effect.sync(() =>
                MutableRef.update(errors, (values) => Array.append(values, error.reason._tag))
              )
            ),

            HttpClient.transformResponse(
              Effect.onInterrupt(() =>
                Effect.sync(() => {
                  MutableRef.increment(interrupted)
                })
              )
            )
          )
        })
      ).pipe(Layer.provide(FetchHttpClient.layer))

      const started = yield* Clock.monotonicTimeNanos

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
          Boolean.match(mode === "unrelated", {
            onTrue: () => Effect.withSpan("application.unrelated"),
            onFalse: () => observe("Jobs.execute")
          }),
          Effect.withTracer(tracer)
        )

        assert.strictEqual(MutableRef.get(attempts), 0, "job completes before export begins")

        // A disconnected collector triggers a transport retry after one second.
        // A manual 500 ms wait followed by 500 ms of shutdown races that retry.
        // Exercise the bounded shutdown flush alone for both transport faults.
        const flush = yield* Effect.when(
          (yield* OtlpExporter.Flusher).flush.pipe(Effect.timeoutOption("500 millis")),
          Effect.succeed(manual)
        )

        return { result, flush }
      }).pipe(
        Effect.provide(
          Layer.mergeAll(OtlpSerialization.layerJson, OtlpExporter.layerFlusher, Logger.layer([]), transport)
        ),
        Effect.scoped
      )

      assert.strictEqual(result, 42)
      assert.strictEqual(MutableRef.get(attempts), 1)
      assert.strictEqual(MutableRef.get(received).length, 1)
      const [request] = MutableRef.get(received)
      assert.ok(request)
      assert.strictEqual(request.method, "POST")
      assert.strictEqual(request.url, "/v1/traces")

      Boolean.match(mode === "unrelated", {
        // The old attempt counter and business result pass with unrelated telemetry.
        onTrue: () => assert.throws(() => assertJobExport(request.body), chai.AssertionError),
        onFalse: () => assertJobExport(request.body)
      })

      expect(MutableRef.get(statuses)).toStrictEqual(Option.toArray(Option.fromNullishOr(status)))

      expect(MutableRef.get(errors)).toStrictEqual(
        Boolean.match(mode === "disconnected", {
          onTrue: () => ["TransportError"],
          onFalse: () => []
        })
      )

      assert.strictEqual(MutableRef.get(interrupted), Number(mode === "slow"))
      assert.strictEqual(Option.isSome(Option.flatten(flush)), manual)

      assert.ok(
        (yield* Clock.monotonicTimeNanos) - started < 2_500_000_000n,
        "bounded finite workload/shutdown"
      )
    })
  )
})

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
      Array.some(
        samples,
        (metric) =>
          metric.id === "effect_jobs_operation_total" && metric.type === "Counter" && metric.state.count === 1
      )
    )

    const defect = new Error("SYNTHETIC_SYNC_SINK_DEFECT")

    const logger = Logger.make(() => {
      // oxlint-disable-next-line effect-jobs/no-throw -- A synchronous foreign logger must throw to exercise defect capture.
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
      assert.strictEqual(candidate.cause.reasons.length, 1)
      const [reason] = candidate.cause.reasons
      assert.ok(reason && Cause.isDieReason(reason))
      assert.strictEqual(reason.defect, defect)
    }

    assertSinkDefect(exit)

    const unrelatedFailure = yield* Effect.exit(
      Effect.fail("SYNTHETIC_BUSINESS_FAILURE").pipe(
        observe("Jobs.execute"),
        Effect.provide(Logger.layer([]))
      )
    )

    assert.strictEqual(unrelatedFailure._tag, "Failure")
    assert.throws(() => assertSinkDefect(unrelatedFailure), chai.AssertionError)
  })
)
