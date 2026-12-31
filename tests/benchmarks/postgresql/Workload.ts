import { createHistogram } from "node:perf_hooks"
import { count, eq } from "drizzle-orm"
import * as Pg from "drizzle-orm/postgres/effect"
import * as Array from "effect/Array"
import * as Boolean from "effect/Boolean"
import * as Clock from "effect/Clock"
import * as Console from "effect/Console"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Layer from "effect/Layer"
import * as Metric from "effect/Metric"
import * as MutableRef from "effect/MutableRef"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as Str from "effect/String"
import { assert } from "vitest"
import { localSkips } from "../../../src/core/Telemetry.ts"
import { events, runs } from "../../../src/drizzle/PostgresTables.ts"
import { Job, Jobs, Retry } from "../../../src/index.ts"
import * as Postgres from "../../../src/Postgres.ts"
import * as Fixture from "../../postgresql/Fixture.ts"
import * as Database from "../../runtime/Database.ts"
import * as Server from "./Server.ts"
import type { plan } from "./Support.ts"
import * as Telemetry from "./Telemetry.ts"

const input = Schema.Struct({ sequence: Schema.Int, data: Schema.String })
const Keep = Job.make("Keep", { input, success: Schema.Int })
const Purge = Job.make("Purge", { input, success: Schema.Int })
const catalog = Jobs.make("Soak").pipe(Jobs.add(Keep), Jobs.add(Purge))
const data = Str.repeat("x", 1024)
const retry = Retry.fixed({ attempts: 2, delay: 25 })

const encode = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))

export const workload = (options: ReturnType<typeof plan>) =>
  Effect.gen(function* () {
    const instance = yield* Effect.acquireRelease(Effect.sync(Database.profiled), (db) =>
      Effect.sync(db.close)
    )

    yield* Fixture.wait(instance).pipe(Effect.timeout("30 seconds"))

    const observer = yield* Layer.build(
      Pg.DrizzlePostgresClient.layer({ url: instance.url, maxConnections: 1 })
    )

    const server = yield* Effect.provideContext(Server.connect, observer)

    return yield* Effect.gen(function* () {
      const db = yield* Fixture.migrate()
      const phases = Telemetry.phases()
      const storage = Layer.succeed(Jobs.Store, phases.observe(yield* Postgres.make(db)))
      const pool = db.$client.pool
      const lag = Telemetry.distribution()
      const starts = Telemetry.distribution()
      const attempts = Array.makeBy(options.total, () => MutableRef.make(0))
      const submittedAt = Array.makeBy(options.total, () => MutableRef.make(0n))
      const latency = createHistogram()

      const startLatencyMs = () => ({
        samples: latency.count,
        p50: latency.percentile(50) / 1e6,
        p95: latency.percentile(95) / 1e6,
        p99: latency.percentile(99) / 1e6
      })

      const expectedAttempts = (sequence: number) =>
        Boolean.match(sequence % 20 === 0, { onTrue: () => 2, onFalse: () => 1 })

      const handle = Effect.fnUntraced(function* (value: typeof input.Type) {
        const current = yield* Job.Current
        assert.strictEqual(value.data, data)
        const previous = attempts[value.sequence]
        assert(previous !== undefined)
        assert.strictEqual(current.attempt, MutableRef.get(previous) + 1)
        MutableRef.set(previous, current.attempt)
        const start = submittedAt[value.sequence]
        assert(start !== undefined)
        const elapsed = (yield* Clock.monotonicTimeNanos) - MutableRef.get(start)

        yield* Effect.when(
          Effect.sync(() => {
            starts.record(elapsed)
            latency.record(elapsed)
          }),
          Effect.succeed(current.attempt === 1)
        )

        yield* phases.measure("handler", Effect.sleep(5))

        yield* Effect.failSync(() => new Job.Transient({})).pipe(
          Effect.when(Effect.succeed(value.sequence % 20 === 0 && current.attempt === 1))
        )

        return value.sequence
      })

      const keep = Keep.handle(handle, { retry })
      const purge = Purge.handle(handle, { retry, queue: "temporary", retention: { success: 0 } })

      const workers = Array.makeBy(options.workers, (i) =>
        Jobs.worker(keep, purge, { id: `worker-${i}`, capacity: options.capacity }).pipe(
          Layer.provide(storage)
        )
      )

      const services = Layer.merge(Jobs.client(catalog), Jobs.Admin.layer).pipe(Layer.provide(storage))

      return yield* Effect.gen(function* () {
        const admin = yield* Jobs.Admin
        const runtime = yield* Telemetry.runtime
        const startedAt = yield* Clock.currentTimeMillis

        const progress = MutableRef.make({
          submitted: 0,
          settled: 0,
          removed: 0,
          peakBacklog: 0,
          peakRssBytes: 0,
          peakSessions: 0,
          peakActive: 0,
          recovered: 0,
          committedAttempts: 0
        })

        const expected = options.total + Math.ceil(options.total / 20)
        const batch = Array.range(0, options.rate - 1)

        const produce = Effect.forEach(
          Array.range(0, options.duration - 1),
          (second) =>
            Effect.forEach(
              batch,
              (i) =>
                Effect.gen(function* () {
                  const sequence = second * options.rate + i
                  const due = startedAt + (sequence * 1000) / options.rate
                  const delay = due - (yield* Clock.currentTimeMillis)
                  yield* Effect.sleep(delay).pipe(Effect.when(Effect.succeed(delay > 0)))
                  const job = Boolean.match(sequence % 10 === 0, { onTrue: () => Purge, onFalse: () => Keep })
                  const start = submittedAt[sequence]
                  assert(start !== undefined)
                  lag.record(BigInt(Math.max(0, Math.round(((yield* Clock.currentTimeMillis) - due) * 1e6))))
                  MutableRef.set(start, yield* Clock.monotonicTimeNanos)

                  yield* phases.measure(
                    "submit",
                    Jobs.transaction(job.submit({ sequence, data }, { key: String(sequence) }))
                  )

                  MutableRef.update(progress, (state) => ({
                    ...state,
                    submitted: state.submitted + 1,
                    committedAttempts: state.committedAttempts + expectedAttempts(sequence)
                  }))
                }),
              { concurrency: 4, discard: true }
            ),
          { concurrency: 1, discard: true }
        )

        const consume = Effect.whileLoop({
          while: () => MutableRef.get(progress).settled < expected,
          body: () =>
            Effect.gen(function* () {
              const report = yield* phases.measure("drain", Jobs.drain({ limit: 32 }), (pass) => pass.started)

              MutableRef.update(progress, (state) => ({
                ...state,
                settled: state.settled + report.settled,
                recovered: state.recovered + report.recovered
              }))

              assert.strictEqual(report.recovered, 0)
              assert.strictEqual(report.started, report.settled)
              yield* Effect.sleep(25).pipe(Effect.when(Effect.succeed(report.started === 0)))
            }),
          step: () => {}
        })

        const samples = MutableRef.make<Readonly<Record<string, number>>>({})

        const snapshot = () => ({
          ...MutableRef.get(progress),
          slowSamples: MutableRef.get(samples),
          rssBytes: process.memoryUsage.rss(),
          startLatencyMs: startLatencyMs()
        })

        const baseline = MutableRef.make({ at: yield* Clock.monotonicTimeNanos, ...MutableRef.get(progress) })

        const pressure = () => ({
          samples: 0,
          missed: 0,
          peakUsed: 0,
          peakWaiting: 0,
          queuedSamples: 0,
          locks: 0,
          io: 0
        })

        const poolSamples = MutableRef.make(pressure())

        const report = (event: "progress" | "drained" | "incomplete") =>
          Effect.gen(function* () {
            const current = { at: yield* Clock.monotonicTimeNanos, ...MutableRef.get(progress) }
            const prior = MutableRef.getAndSet(baseline, current)
            const intervalMs = Number(current.at - prior.at) / 1e6
            const rate = (n: number) => Math.round((n * 100000) / Math.max(intervalMs, 1)) / 100

            const window = {
              intervalMs,
              submittedPerSecond: rate(current.submitted - prior.submitted),
              settledPerSecond: rate(current.settled - prior.settled),
              backlog: current.committedAttempts - current.settled,
              backlogDelta:
                current.committedAttempts - prior.committedAttempts - (current.settled - prior.settled),
              producerLag: lag.take(),
              firstStart: starts.take(),
              phases: yield* phases.take,
              runtime: runtime.take(),
              pool: MutableRef.getAndSet(poolSamples, pressure())
            }

            const at = yield* Clock.currentTimeMillis

            const snapshotAt = {
              event,
              at,
              elapsedMs: at - startedAt,
              ...snapshot(),
              localSkips: {
                route: (yield* Metric.value(localSkips("route"))).count,
                claim: (yield* Metric.value(localSkips("claim"))).count
              }
            }

            const database = yield* server.report.pipe(
              Effect.interruptible,
              Effect.timeout("2 seconds"),
              Effect.option
            )

            const line = yield* encode({ ...snapshotAt, window, database: Option.getOrNull(database) })
            yield* Console.log(line)
          }).pipe(Effect.uninterruptible)

        const monitor = Effect.gen(function* () {
          const sessions = yield* server.sessions.pipe(Effect.timeout("2 seconds"), Effect.option)
          const rows = Option.getOrElse(sessions, () => [])
          const running = Array.filter(rows, ({ state }) => state === "active")

          MutableRef.update(poolSamples, (s) => ({
            samples: s.samples + 1,
            missed: s.missed + Number(Option.isNone(sessions)),
            peakUsed: Math.max(s.peakUsed, pool.size - pool.idleCount),
            peakWaiting: Math.max(s.peakWaiting, pool.waiting),
            queuedSamples: s.queuedSamples + Number(pool.waiting > 0),
            locks: s.locks + Array.filter(running, ({ wait }) => wait === "Lock").length,
            io: s.io + Array.filter(running, ({ wait }) => wait === "IO").length
          }))

          Array.forEach(running, (session) =>
            Option.map(Option.fromNullishOr(session.slow), (label) =>
              MutableRef.update(samples, (counts) => ({ ...counts, [label]: (counts[label] ?? 0) + 1 }))
            )
          )

          MutableRef.update(progress, (state) => ({
            ...state,
            peakRssBytes: Math.max(state.peakRssBytes, process.memoryUsage.rss()),
            peakSessions: Math.max(state.peakSessions, rows.length),
            peakActive: Math.max(state.peakActive, running.length),
            peakBacklog: Math.max(state.peakBacklog, state.committedAttempts - state.settled)
          }))

          yield* Effect.sleep(200)
        }).pipe(Effect.forever)

        const sweep = Effect.gen(function* () {
          const page = yield* phases.measure("cleanup", admin.cleanup({ limit: 500 }), (page) => page.removed)

          MutableRef.update(progress, (state) => ({
            ...state,
            removed: state.removed + page.removed
          }))

          yield* Effect.sleep(200)
        }).pipe(
          Effect.repeat({
            while: () => {
              const { settled, removed } = MutableRef.get(progress)

              return settled < expected || removed < Math.ceil(options.total / 10)
            }
          })
        )

        const reporter = Effect.forever(Effect.andThen(Effect.sleep(10_000), report("progress")))

        const work = Effect.all(
          [produce, sweep, ...Array.map(workers, (worker) => Effect.provide(consume, worker))],
          {
            concurrency: "unbounded",
            discard: true
          }
        )

        const elapsedMs = yield* Effect.raceAllFirst([work, monitor, reporter]).pipe(
          Effect.andThen(Clock.currentTimeMillis),
          Effect.map((now) => now - startedAt),
          Effect.timeout((options.duration + 60) * 1000),
          Effect.onExit(
            Exit.match({
              onSuccess: () => report("drained"),
              onFailure: () => report("incomplete")
            })
          )
        )

        const { submitted, settled, removed } = MutableRef.get(progress)
        assert.strictEqual(submitted, options.total)
        assert.strictEqual(latency.count, submitted)
        assert.strictEqual(settled, expected)
        assert.strictEqual(removed, Math.ceil(options.total / 10))
        assert(Array.every(attempts, (n, i) => MutableRef.get(n) === expectedAttempts(i)))
        const retained = submitted - removed

        assert.deepEqual(yield* db.select({ n: count() }).from(runs).where(eq(runs.state, "Succeeded")), [
          { n: retained }
        ])

        assert.deepEqual(yield* db.select({ n: count() }).from(runs), [{ n: retained }])
        assert.deepEqual(yield* db.select({ n: count() }).from(events), [{ n: retained * 3 }])

        return { event: "verified", ...snapshot(), retained, events: retained * 3, elapsedMs }
      }).pipe(Effect.provide(services))
    }).pipe(Effect.provide(Fixture.connect(instance)))
  }).pipe(Effect.scoped, Effect.provideService(Metric.MetricRegistry, new Map()))
