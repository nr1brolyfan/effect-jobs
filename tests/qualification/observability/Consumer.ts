// Synthetic application-owned consumer. No credentials, external endpoint or production storage.
import assert from "node:assert/strict"
import { writeFileSync } from "node:fs"
import type { Connection } from "effect/sql/SqlConnection"
import type { PreparedJob } from "../../../src/JobContract.js"
import type { JobEnqueueService } from "../../../src/JobEnqueue.js"
import * as BoundedSink from "./BoundedSink.ts"
import * as Probe from "./Probe.ts"

const { Cause, Duration, Effect, Exit, Layer, Logger, Metric, References, Schema } = Probe.effect
const { HttpClient } = Probe.http
const { OtlpExporter, OtlpLogger, OtlpMetrics, OtlpSerialization, OtlpTracer } = Probe.otlp
const { ConnectionError, SqlError } = Probe.errors
const { Job, Queue, Policy, Group, Worker, Storage, JobApi, libraryProvenance } = Probe

const [Producer, Enqueue, Native] = await Promise.all([
  Probe.library("JobProducer"),
  Probe.library("JobEnqueue"),
  Probe.library("PostgreSqlNative")
])

const base = process.env.OBS_COLLECTOR_URL
const metricBase = process.env.OBS_METRIC_URL
assert(base && metricBase && process.env.OBS_RECEIPT)
assert.match(base, /^http:\/\/127\.0\.0\.1:\d+$/)
assert.match(metricBase, /^http:\/\/127\.0\.0\.1:\d+$/)
const queue = Effect.runSync(Queue.make("synthetic"))

const job = Effect.runSync(
  Job.make({
    name: "synthetic",
    payload: Schema.Struct({ value: Schema.String })
  })
)

const policy = Policy.defaultPolicy

const production = Effect.runSync(
  Producer.make("synthetic").pipe(Producer.withSlot("run", job, { queue, policy }))
)

const group = Effect.runSync(Group.make("synthetic", { synthetic: job }))
const controlCanary = "SYNTHETIC_NATIVE_CONTROL_CANARY"
const transactionService = Probe.sql.TransactionConnection(1)
const unexpected = () => Effect.die("Unexpected SQL query in transaction control probe")

const connection: Connection = {
  execute: unexpected,
  executeRaw: unexpected,
  executeUnprepared: unexpected,
  executeStream: () => Probe.effect.Stream.die("Unexpected SQL stream"),
  executeValues: unexpected,
  executeValuesUnprepared: unexpected
}

const withTransaction = Probe.sql.makeWithTransaction({
  transactionService,
  spanAttributes: [],
  acquireConnection: () => Effect.succeed(connection),
  begin: () => Effect.void,
  savepoint: () => Effect.void,
  rollback: () => Effect.void,
  rollbackSavepoint: () => Effect.void,
  commit: () =>
    Effect.fail(
      new SqlError({
        reason: new ConnectionError({
          message: controlCanary,
          cause: new Error(controlCanary)
        })
      })
    )
})

const native = Native.make({
  client: { transactionService, withTransaction },
  operationTimeout: Duration.millis(100)
})

let invoked = 0

const program = Effect.gen(function* () {
  const sink = yield* BoundedSink.make({
    traces: `${base}/v1/traces`,
    logs: `${base}/v1/logs`,
    metrics: `${metricBase}/v1/metrics`
  })

  return yield* Effect.gen(function* () {
    const options = {
      resource: {
        serviceName: "jobs-synthetic",
        serviceVersion: "test",
        attributes: { "deployment.environment.name": "test" }
      },
      exportInterval: Duration.hours(1),
      shutdownTimeout: Duration.millis(500)
    }

    const tracer = sink.tracer(
      yield* OtlpTracer.make({
        ...options,
        url: `${base}/v1/traces`,
        maxBatchSize: 1
      })
    )

    const logger = sink.logger(
      yield* OtlpLogger.make({
        ...options,
        url: `${base}/v1/logs`,
        maxBatchSize: 1
      })
    )

    yield* OtlpMetrics.make({ ...options, url: `${metricBase}/v1/metrics` })
    let prepared: PreparedJob | undefined

    const enqueue: JobEnqueueService["enqueue"] = (input) =>
      Effect.map(input, (value) => {
        prepared = value

        return Probe.Contract.EnqueueResult.Inserted({ jobId: Probe.Identity.JobId.make("synthetic-job") })
      })

    const producer = Enqueue.JobEnqueue.of({ enqueue, enqueueStandalone: enqueue })

    const work = Effect.gen(function* () {
      yield* production
        .enqueue({
          payload: { value: "SYNTHETIC_PAYLOAD_CANARY" },
          operationId: "SYNTHETIC_PRODUCER_CANARY",
          slot: "run"
        })
        .pipe(Effect.provideService(Enqueue.JobEnqueue, producer))

      assert(prepared)
      const fixture = Probe.singleJob("synthetic-job", prepared)

      const handlers = Group.handlers(group, (_handlers) =>
        _handlers.handle("synthetic", () =>
          Effect.sync(() => {
            invoked++
          })
        )
      )

      const worker = yield* Worker.make(yield* JobApi.make(group.name).pipe(JobApi.addGroup(group)), {
        queues: [{ queue }]
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            Storage.layer({ store: fixture.store, operationResponseBudget: Duration.millis(100) }),
            handlers
          )
        )
      )

      yield* Worker.drain(queue, { maxJobs: 1, recoveryLimit: 1 }).pipe(
        Effect.provideService(Worker.JobWorker, worker)
      )

      assert(fixture.finalized)

      const exit = yield* native.ownedTransaction(() => Effect.void).pipe(Effect.exit)
      assert.ok(Exit.isFailure(exit) && !Cause.pretty(exit.cause).includes(controlCanary))
      yield* (yield* OtlpExporter.Flusher).flush
      yield* sink.flush

      // #region motel debug
      // H1: native transaction failure escapes before controls; H2: annotations survive
      // serialization; H3: positive app failure remains queryable after scoped protection.
      yield* Effect.logInfo("synthetic query control").pipe(
        Effect.annotateLogs({
          "debug.session": "observability",
          "debug.hypothesis": "annotations"
        })
      )

      yield* Effect.die(new Error("SYNTHETIC_APP_POSITIVE_CONTROL")).pipe(
        Effect.withSpan("application.positive", {
          attributes: {
            "debug.session": "observability",
            "debug.hypothesis": "app-boundary"
          }
        }),
        Effect.exit
      )
      // #endregion motel debug
    }).pipe(Effect.withTracer(tracer), Effect.provide(Logger.layer([logger])))

    yield* work
    assert.equal(invoked, 1)
    yield* (yield* OtlpExporter.Flusher).flush
    yield* sink.flush.pipe(Effect.timeout(10_000))

    return { captures: [...sink.captures], accepted: [...sink.accepted], sinkStats: sink.stats }
  }).pipe(Effect.provideService(HttpClient.HttpClient, sink.client))
}).pipe(
  Effect.provide(Layer.mergeAll(OtlpExporter.layerFlusher, OtlpSerialization.layerJson)),
  Effect.provideService(Metric.MetricRegistry, new Map()),
  Effect.provideService(Metric.CurrentMetricAttributes, {
    "request.id": "SYNTHETIC_REQUEST_CANARY"
  }),
  Effect.provideService(References.MinimumLogLevel, "Debug"),
  Effect.scoped
)

// Upstream 202 is local admission only; accepted below records real collector replies.
const { captures, accepted, sinkStats } = await Effect.runPromise(program)
assert.ok(captures.length >= 3)
assert.ok(accepted.length >= 3 && accepted.every((entry) => entry.status === 200))
const exported = captures.map((entry) => entry.body).join("\n")
assert.ok(exported.includes("SYNTHETIC_APP_POSITIVE_CONTROL"))

for (const canary of [
  controlCanary,
  "SYNTHETIC_PAYLOAD_CANARY",
  "SYNTHETIC_PRODUCER_CANARY",
  "SYNTHETIC_LEASE",
  "SYNTHETIC_REQUEST_CANARY"
]) {
  assert.ok(!exported.includes(canary), `export leaked synthetic private value`)
}

const decodeMetrics = Schema.decodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      resourceMetrics: Schema.Array(
        Schema.Struct({
          scopeMetrics: Schema.Array(
            Schema.Struct({
              metrics: Schema.Array(
                Schema.Struct({ name: Schema.String, unit: Schema.String.pipe(Schema.optionalKey) })
              )
            })
          )
        })
      )
    })
  )
)

const metrics = captures
  .filter((entry) => entry.url.endsWith("/v1/metrics"))
  .flatMap((entry) =>
    decodeMetrics(entry.body).resourceMetrics.flatMap((resource) =>
      resource.scopeMetrics.flatMap((scope) => scope.metrics)
    )
  )

assert.ok(
  metrics.some((metric) => metric.name === "effect_jobs_operation_duration_millis" && metric.unit === "ms")
)

writeFileSync(
  process.env.OBS_RECEIPT,
  JSON.stringify(
    {
      library: libraryProvenance,
      runtime: process.version,
      bun: process.versions.bun,
      invoked,
      captures,
      accepted,
      sinkStats,
      limits: BoundedSink.limits
    },
    null,
    2
  )
)
