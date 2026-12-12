// @effect-diagnostics unstableApiUsage:off
import { Effect, Layer } from "effect"
import { HttpClient, HttpClientResponse } from "effect/http"
import { OtlpExporter, OtlpSerialization, OtlpTracer } from "effect/observability"

/** Exercise the real encoder and flush all frames into a synthetic transport. */
export const captureTrace = <A, E, R>(operation: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const frames: string[] = []

    const client = HttpClient.make((request) =>
      Effect.sync(() => {
        if (request.body._tag !== "Uint8Array") {
          throw new Error("Expected OTLP bytes")
        }

        frames.push(new TextDecoder().decode(request.body.body))

        return HttpClientResponse.fromWeb(request, new Response(null, { status: 202 }))
      })
    )

    const tracer = yield* OtlpTracer.make({
      url: "http://synthetic.invalid/v1/traces",
      resource: { serviceName: "synthetic-privacy" },
      exportInterval: "1 hour",
      shutdownTimeout: "500 millis"
    }).pipe(Effect.provideService(HttpClient.HttpClient, client))

    const exit = yield* operation.pipe(
      Effect.exit,
      Effect.withSpan("fixture.parent"),
      Effect.withTracer(tracer)
    )

    yield* (yield* OtlpExporter.Flusher).flush

    const spans = frames.flatMap((bytes) =>
      (JSON.parse(bytes) as OtlpTracer.TraceData).resourceSpans.flatMap((resource) =>
        resource.scopeSpans.flatMap((scope) => scope.spans)
      )
    )

    const parent = spans.find((span) => span.name === "fixture.parent")

    if (!parent || !spans.some((span) => span.parentSpanId === parent.spanId)) {
      return yield* Effect.die("Missing OTLP parent or child")
    }

    return { exit, parent, spans, bytes: frames.join("\n") }
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.mergeAll(OtlpExporter.layerFlusher, OtlpSerialization.layerJson))
  )
