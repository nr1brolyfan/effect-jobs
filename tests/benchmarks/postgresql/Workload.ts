import { count, eq } from "drizzle-orm"
import * as Array from "effect/Array"
import * as Boolean from "effect/Boolean"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as MutableRef from "effect/MutableRef"
import * as Schema from "effect/Schema"
import * as Str from "effect/String"
import { assert } from "vitest"
import { events, runs } from "../../../src/drizzle/PostgresTables.js"
import { Job, Jobs, Retry } from "../../../src/index.js"
import * as Postgres from "../../../src/Postgres.js"
import * as Fixture from "../../postgresql/Fixture.js"
import type { plan } from "./Support.ts"

const input = Schema.Struct({ sequence: Schema.Int, data: Schema.String })
const Keep = Job.make("Keep", { input, success: Schema.Int })
const Purge = Job.make("Purge", { input, success: Schema.Int })
const catalog = Jobs.make("Soak").pipe(Jobs.add(Keep), Jobs.add(Purge))
const data = Str.repeat("x", 1024)
const retry = Retry.fixed({ attempts: 2, delay: 25 })

export const workload = (options: ReturnType<typeof plan>) =>
  Effect.gen(function* () {
    const instance = yield* Fixture.database
    yield* Fixture.wait(instance)

    return yield* Effect.gen(function* () {
      const db = yield* Fixture.migrate()
      const storage = Postgres.layer(db)
      const attempts = Array.makeBy(options.total, () => MutableRef.make(0))

      const expectedAttempts = (sequence: number) =>
        Boolean.match(sequence % 20 === 0, { onTrue: () => 2, onFalse: () => 1 })

      const handle = Effect.fnUntraced(function* (value: typeof input.Type) {
        const current = yield* Job.Current
        assert.strictEqual(value.data, data)
        const previous = attempts[value.sequence]
        assert(previous !== undefined)
        assert.strictEqual(current.attempt, MutableRef.get(previous) + 1)
        MutableRef.set(previous, current.attempt)
        yield* Effect.sleep(5)

        yield* Effect.failSync(() => new Job.Transient({})).pipe(
          Effect.when(Effect.succeed(value.sequence % 20 === 0 && current.attempt === 1))
        )

        return value.sequence
      })

      const keep = Keep.handle(handle, { retry })
      const purge = Purge.handle(handle, { retry, queue: "temporary", retention: { success: 0 } })

      const workers = Array.makeBy(options.workers, (i) =>
        Jobs.worker(keep, purge, { id: `worker-${i}`, capacity: 4 }).pipe(Layer.provide(storage))
      )

      const services = Layer.merge(Jobs.client(catalog), Jobs.Admin.layer).pipe(Layer.provide(storage))

      return yield* Effect.gen(function* () {
        const admin = yield* Jobs.Admin
        const startedAt = yield* Clock.currentTimeMillis

        const progress = MutableRef.make({
          submitted: 0,
          settled: 0,
          removed: 0,
          peakBacklog: 0,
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
                  yield* Jobs.transaction(job.submit({ sequence, data }, { key: String(sequence) }))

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
              const report = yield* Jobs.drain({ limit: 32 })
              assert.strictEqual(report.recovered, 0)
              assert.strictEqual(report.started, report.settled)
              MutableRef.update(progress, (state) => ({ ...state, settled: state.settled + report.settled }))
              yield* Effect.sleep(25).pipe(Effect.when(Effect.succeed(report.started === 0)))
            }),
          step: () => {}
        })

        const sweep = Effect.gen(function* () {
          const page = yield* admin.cleanup({ limit: 500 })

          MutableRef.update(progress, (state) => ({
            ...state,
            removed: state.removed + page.removed,
            peakBacklog: Math.max(state.peakBacklog, state.committedAttempts - state.settled)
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

        yield* Effect.all(
          [produce, sweep, ...Array.map(workers, (worker) => Effect.provide(consume, worker))],
          {
            concurrency: "unbounded",
            discard: true
          }
        ).pipe(Effect.timeout((options.duration + 60) * 1000))

        const elapsedMs = (yield* Clock.currentTimeMillis) - startedAt
        const { submitted, settled, removed, peakBacklog } = MutableRef.get(progress)
        assert.strictEqual(submitted, options.total)
        assert.strictEqual(settled, expected)
        assert.strictEqual(removed, Math.ceil(options.total / 10))
        assert(Array.every(attempts, (n, i) => MutableRef.get(n) === expectedAttempts(i)))
        const retained = submitted - removed

        assert.deepEqual(yield* db.select({ n: count() }).from(runs).where(eq(runs.state, "Succeeded")), [
          { n: retained }
        ])

        assert.deepEqual(yield* db.select({ n: count() }).from(runs), [{ n: retained }])
        assert.deepEqual(yield* db.select({ n: count() }).from(events), [{ n: retained * 3 }])

        return { submitted, settled, removed, retained, peakBacklog, elapsedMs }
      }).pipe(Effect.provide(services))
    }).pipe(Effect.provide(Fixture.connect(instance)))
  }).pipe(Effect.scoped)
