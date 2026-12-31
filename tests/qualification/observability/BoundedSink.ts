// Application-owned synthetic OTLP sink, not a shipped library provider.
import type * as Log from "effect/Logger"
import type * as Trace from "effect/Tracer"
import { effect, http } from "./Probe.ts"

const {
  Array: Arr,
  Boolean,
  Match,
  MutableRef,
  Option,
  Context,
  Effect,
  Fiber,
  Logger,
  Metric,
  Queue,
  Tracer,
  Schema
} = effect

const { HttpClient, HttpClientResponse } = http

const traceFrame = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      resourceSpans: Schema.Array(
        Schema.Struct({ scopeSpans: Schema.Array(Schema.Struct({ spans: Schema.Array(Schema.Unknown) })) })
      )
    })
  )
)

const logFrame = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      resourceLogs: Schema.Array(
        Schema.Struct({
          scopeLogs: Schema.Array(Schema.Struct({ logRecords: Schema.Array(Schema.Unknown) }))
        })
      )
    })
  )
)

// One worker, no retries. Drop telemetry under pressure, never queue job mutations.
export const limits = Object.freeze({
  queueItems: 64,
  queueBytes: 512 * 1024,
  itemBytes: 64 * 1024,
  sourceRecords: 32,
  requestMillis: 75,
  shutdownMillis: 350,
  captureItems: 64,
  captureBytes: 1024 * 1024
})

const admission = Metric.counter("synthetic_telemetry_admission_total", {
  incremental: true
})

const delivery = Metric.counter("synthetic_telemetry_delivery_total", {
  incremental: true
})

export const make = (urls: { traces: string; logs: string; metrics: string }) =>
  Effect.gen(function* () {
    const context = Context.add(yield* Effect.context(), Metric.CurrentMetricAttributes, {})
    const queue = yield* Queue.dropping<{ url: string; body: Uint8Array<ArrayBuffer> }>(limits.queueItems)

    const state = MutableRef.make({
      admitted: 0,
      delivered: 0,
      failed: 0,
      droppedQueue: 0,
      droppedOversize: 0,
      droppedSource: 0,
      droppedClosed: 0,
      droppedShutdown: 0,
      queuedItems: 0,
      queuedBytes: 0,
      inFlight: 0,
      inFlightBytes: 0,
      sourcePending: 0,
      maxQueuedItems: 0,
      maxQueuedBytes: 0,
      maxInFlight: 0,
      maxInFlightBytes: 0,
      maxSourcePending: 0,
      captureBytes: 0,
      closed: false
    })

    // The sustained probe holds this live view across scope finalization.
    const stats = {
      get admitted() {
        return MutableRef.get(state).admitted
      },
      get delivered() {
        return MutableRef.get(state).delivered
      },
      get failed() {
        return MutableRef.get(state).failed
      },
      get droppedQueue() {
        return MutableRef.get(state).droppedQueue
      },
      get droppedOversize() {
        return MutableRef.get(state).droppedOversize
      },
      get droppedSource() {
        return MutableRef.get(state).droppedSource
      },
      get droppedClosed() {
        return MutableRef.get(state).droppedClosed
      },
      get droppedShutdown() {
        return MutableRef.get(state).droppedShutdown
      },
      get queuedItems() {
        return MutableRef.get(state).queuedItems
      },
      get queuedBytes() {
        return MutableRef.get(state).queuedBytes
      },
      get inFlight() {
        return MutableRef.get(state).inFlight
      },
      get inFlightBytes() {
        return MutableRef.get(state).inFlightBytes
      },
      get sourcePending() {
        return MutableRef.get(state).sourcePending
      },
      get maxQueuedItems() {
        return MutableRef.get(state).maxQueuedItems
      },
      get maxQueuedBytes() {
        return MutableRef.get(state).maxQueuedBytes
      },
      get maxInFlight() {
        return MutableRef.get(state).maxInFlight
      },
      get maxInFlightBytes() {
        return MutableRef.get(state).maxInFlightBytes
      },
      get maxSourcePending() {
        return MutableRef.get(state).maxSourcePending
      },
      get captureBytes() {
        return MutableRef.get(state).captureBytes
      },
      get closed() {
        return MutableRef.get(state).closed
      }
    }

    const update = (patch: Partial<typeof stats>) =>
      MutableRef.update(state, (current) => ({ ...current, ...patch }))

    const captures = MutableRef.make<Array<{ url: string; body: string }>>([])
    const accepted = MutableRef.make<Array<{ url: string; status: number }>>([])
    const count = (outcome: string) => Metric.withAttributes(admission, { outcome }).updateUnsafe(1, context)

    const drop = (
      key: "droppedSource" | "droppedClosed" | "droppedOversize" | "droppedQueue",
      outcome: string
    ) => {
      update({ [key]: stats[key] + 1 })
      count(outcome)
    }

    const source = () =>
      Boolean.match(stats.closed || stats.sourcePending >= limits.sourceRecords, {
        onTrue: () => {
          drop("droppedSource", "source-overflow")

          return false
        },
        onFalse: () => {
          const sourcePending = stats.sourcePending + 1
          update({ sourcePending, maxSourcePending: Math.max(stats.maxSourcePending, sourcePending) })

          return true
        }
      })

    // maxBatchSize is a threshold: release every record in a coalesced frame.
    const reservations = (url: string, body: Uint8Array) =>
      Match.value(url).pipe(
        Match.when(
          (endpoint) => endpoint === urls.traces,
          () =>
            traceFrame(Buffer.from(body).toString("utf8")).pipe(
              Effect.map((frame) =>
                Arr.reduce(frame.resourceSpans, 0, (sum, r) =>
                  Arr.reduce(r.scopeSpans, sum, (n, s) => n + s.spans.length)
                )
              )
            )
        ),
        Match.when(
          (endpoint) => endpoint === urls.logs,
          () =>
            logFrame(Buffer.from(body).toString("utf8")).pipe(
              Effect.map((frame) =>
                Arr.reduce(frame.resourceLogs, 0, (sum, r) =>
                  Arr.reduce(r.scopeLogs, sum, (n, s) => n + s.logRecords.length)
                )
              )
            )
        ),
        Match.orElse(() => Effect.succeed(0)),
        Effect.orDie
      )

    const enqueue = (url: string, body: Uint8Array) => {
      const queuedItems = stats.queuedItems + 1
      const queuedBytes = stats.queuedBytes + body.byteLength

      return Match.value(true).pipe(
        Match.when(
          () => body.byteLength > limits.itemBytes,
          () => Effect.sync(() => drop("droppedOversize", "oversize"))
        ),
        Match.when(
          () => queuedItems > limits.queueItems || queuedBytes > limits.queueBytes,
          () => Effect.sync(() => drop("droppedQueue", "queue-overflow"))
        ),
        Match.orElse(() =>
          Boolean.match(Queue.offerUnsafe(queue, { url, body: Uint8Array.from(body) }), {
            onFalse: () => Effect.die(new Error("Queue accounting oracle")),
            onTrue: () => {
              update({
                admitted: stats.admitted + 1,
                queuedItems,
                queuedBytes,
                maxQueuedItems: Math.max(stats.maxQueuedItems, queuedItems),
                maxQueuedBytes: Math.max(stats.maxQueuedBytes, queuedBytes)
              })

              count("admitted")
              const captureBytes = stats.captureBytes + body.byteLength

              Boolean.match(
                MutableRef.get(captures).length < limits.captureItems && captureBytes <= limits.captureBytes,
                {
                  onTrue: () => {
                    MutableRef.update(captures, (frames) =>
                      Arr.append(frames, { url, body: Buffer.from(body).toString("utf8") })
                    )

                    update({ captureBytes })
                  },
                  onFalse: () => {}
                }
              )

              return Effect.void
            }
          })
        )
      )
    }

    const client = HttpClient.make((request) =>
      Effect.gen(function* () {
        const url = request.url

        yield* Effect.when(
          Effect.die(new Error("Synthetic sink rejected an unconfigured endpoint")),
          Effect.succeed(url !== urls.traces && url !== urls.logs && url !== urls.metrics)
        )

        const body = Match.value(request.body).pipe(
          Match.tag("Uint8Array", (b) => Option.some(b.body)),
          Match.orElse(() => Option.none<Uint8Array>())
        )

        const records = yield* Option.match(body, {
          onSome: (data) => reservations(url, data),
          onNone: () => Effect.succeed(0)
        })

        update({ sourcePending: Math.max(0, stats.sourcePending - records) })

        yield* Boolean.match(stats.closed, {
          onTrue: () => Effect.sync(() => drop("droppedClosed", "closed")),
          onFalse: () =>
            Option.match(body, {
              onNone: () => Effect.sync(() => drop("droppedOversize", "oversize")),
              onSome: (data) => enqueue(url, data)
            })
        })

        // 202 acknowledges only local admission/drop handling.
        return HttpClientResponse.fromWeb(request, new Response("{}", { status: 202 }))
      })
    )

    const worker = yield* Effect.gen(function* () {
      const item = yield* Queue.take(queue)
      const inFlightBytes = item.body.byteLength

      update({
        queuedItems: stats.queuedItems - 1,
        queuedBytes: stats.queuedBytes - inFlightBytes,
        inFlight: 1,
        inFlightBytes,
        maxInFlight: Math.max(stats.maxInFlight, 1),
        maxInFlightBytes: Math.max(stats.maxInFlightBytes, inFlightBytes)
      })

      yield* Effect.tryPromise({
        try: (signal) =>
          // oxlint-disable-next-line effecttsgo/global-fetch-in-effect -- Exercise native Node/Bun redirect rejection and AbortSignal outside the admission HttpClient.
          fetch(item.url, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: item.body,
            redirect: "error",
            signal
          }),
        catch: () => "transport-unavailable"
      }).pipe(
        Effect.tap((response) =>
          Option.match(Option.fromNullishOr(response.body), {
            onNone: () => Effect.void,
            onSome: (body) => Effect.tryPromise(() => body.cancel())
          })
        ),
        Effect.map((response) => response.status),
        Effect.timeoutOption(limits.requestMillis),
        Effect.catch(() => Effect.succeed(Option.none<number>())),
        Effect.tap((status) =>
          Effect.sync(() =>
            Option.match(
              Option.filter(status, (n) => n >= 200 && n < 300),
              {
                onNone: () => {
                  update({ failed: stats.failed + 1 })
                  Metric.withAttributes(delivery, { outcome: "transport-failed" }).updateUnsafe(1, context)
                },
                onSome: (status) => {
                  update({ delivered: stats.delivered + 1 })
                  Metric.withAttributes(delivery, { outcome: "delivered" }).updateUnsafe(1, context)

                  MutableRef.update(accepted, (frames) =>
                    Boolean.match(frames.length < limits.captureItems, {
                      onTrue: () => Arr.append(frames, { url: item.url, status }),
                      onFalse: () => frames
                    })
                  )
                }
              }
            )
          )
        ),
        Effect.ensuring(
          Effect.sync(() => {
            update({ inFlight: 0, inFlightBytes: 0 })
          })
        )
      )
    }).pipe(Effect.forever, Effect.withTracerEnabled(false), Effect.forkScoped)

    const flush = Effect.whileLoop({
      while: () => stats.queuedItems > 0 || stats.inFlight > 0,
      body: () => Effect.sleep(1),
      step: () => {}
    })

    const close = Effect.gen(function* () {
      update({ closed: true })
      yield* flush.pipe(Effect.interruptible, Effect.timeoutOption(limits.shutdownMillis))
      const interruptedRequest = stats.inFlight
      yield* Fiber.interrupt(worker)
      const dropped = stats.queuedItems + interruptedRequest
      update({ droppedShutdown: stats.droppedShutdown + dropped, queuedItems: 0, queuedBytes: 0 })

      yield* Effect.when(
        Effect.sync(() =>
          Metric.withAttributes(delivery, { outcome: "shutdown-drop" }).updateUnsafe(dropped, context)
        ),
        Effect.succeed(dropped > 0)
      )

      yield* Queue.shutdown(queue)
    })

    yield* Effect.addFinalizer(() => close)

    const tracer = (host: Trace.Tracer) => {
      const span: Trace.Tracer["span"] = (options) => {
        // Source admission bounds native exporter records/fibers BEFORE buffering.
        // The synthetic app owns fixed bounded attributes/error values, not arbitrary host data.
        return Boolean.match(options.sampled && source(), {
          onTrue: () => host.span(options),
          onFalse: () => new Tracer.NativeSpan({ ...options, sampled: false })
        })
      }

      return Tracer.make({ context: host.context, span })
    }

    const logger = (host: Log.Logger<unknown, void>) =>
      Logger.make((entry) => {
        Boolean.match(source(), { onTrue: () => host.log(entry), onFalse: () => {} })
      })

    return {
      client,
      stats,
      get captures() {
        return MutableRef.get(captures)
      },
      get accepted() {
        return MutableRef.get(accepted)
      },
      flush,
      tracer,
      logger
    }
  })
