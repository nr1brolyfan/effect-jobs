import assert from "node:assert/strict"
import { count, eq } from "drizzle-orm"
import { Clock, Effect, Layer, Schema } from "effect"
import { events, runs } from "../../../src/drizzle/PostgresTables.js"
import { Job, Jobs, Retry } from "../../../src/index.js"
import * as Postgres from "../../../src/Postgres.js"
import * as Fixture from "../../postgresql/Fixture.js"
import type { plan } from "./Support.ts"

const input = Schema.Struct({ sequence: Schema.Int, data: Schema.String })
const Keep = Job.make("Keep", { input, success: Schema.Int })
const Purge = Job.make("Purge", { input, success: Schema.Int })
const catalog = Jobs.make("Soak").pipe(Jobs.add(Keep), Jobs.add(Purge))
const data = "x".repeat(1024)
const retry = Retry.fixed({ attempts: 2, delay: 25 })

export const workload = (options: ReturnType<typeof plan>) =>
  Effect.gen(function* () {
    const instance = yield* Fixture.database
    yield* Fixture.wait(instance)

    return yield* Effect.gen(function* () {
      const db = yield* Fixture.migrate()
      const storage = Postgres.layer(db)
      const attempts = new Uint8Array(options.total)

      const handle = Effect.fnUntraced(function* (value: typeof input.Type) {
        const current = yield* Job.Current
        assert.equal(value.data, data)
        const previous = attempts[value.sequence]
        assert(previous !== undefined)
        assert.equal(current.attempt, previous + 1)
        attempts[value.sequence] = current.attempt
        yield* Effect.sleep(5)

        if (value.sequence % 20 === 0 && current.attempt === 1) {
          return yield* new Job.Transient({})
        }

        return value.sequence
      })

      const keep = Keep.handle(handle, { retry })
      const purge = Purge.handle(handle, { retry, queue: "temporary", retention: { success: 0 } })

      const workers = Array.from({ length: options.workers }, (_, i) =>
        Jobs.worker(keep, purge, { id: `worker-${i}`, capacity: 4 }).pipe(Layer.provide(storage))
      )

      const services = Layer.merge(Jobs.client(catalog), Jobs.Admin.layer).pipe(Layer.provide(storage))

      return yield* Effect.gen(function* () {
        const admin = yield* Jobs.Admin
        const startedAt = yield* Clock.currentTimeMillis
        let submitted = 0
        let settled = 0
        let removed = 0
        let peakBacklog = 0
        let committedAttempts = 0
        const expected = options.total + Math.ceil(options.total / 20)

        const produce = Effect.gen(function* () {
          const batch = Array.from({ length: options.rate }, (_, i) => i)

          for (let second = 0; second < options.duration; second++) {
            yield* Effect.forEach(
              batch,
              (i) =>
                Effect.gen(function* () {
                  const sequence = second * options.rate + i
                  const due = startedAt + (sequence * 1000) / options.rate
                  const delay = due - (yield* Clock.currentTimeMillis)

                  if (delay > 0) {
                    yield* Effect.sleep(delay)
                  }

                  const job = sequence % 10 === 0 ? Purge : Keep
                  yield* Jobs.transaction(job.submit({ sequence, data }, { key: String(sequence) }))
                  submitted++
                  committedAttempts += sequence % 20 === 0 ? 2 : 1
                }),
              { concurrency: 4, discard: true }
            )
          }
        })

        const consume = Effect.gen(function* () {
          while (settled < expected) {
            const report = yield* Jobs.drain({ limit: 32 })
            assert.equal(report.recovered, 0)
            assert.equal(report.started, report.settled)
            settled += report.settled

            if (report.started === 0) {
              yield* Effect.sleep(25)
            }
          }
        })

        const sweep = Effect.gen(function* () {
          do {
            const page = yield* admin.cleanup({ limit: 500 })
            removed += page.removed
            peakBacklog = Math.max(peakBacklog, committedAttempts - settled)
            yield* Effect.sleep(200)
          } while (settled < expected || removed < Math.ceil(options.total / 10))
        })

        yield* Effect.all([produce, sweep, ...workers.map((worker) => Effect.provide(consume, worker))], {
          concurrency: "unbounded",
          discard: true
        }).pipe(Effect.timeout((options.duration + 60) * 1000))

        const elapsedMs = (yield* Clock.currentTimeMillis) - startedAt
        assert.equal(submitted, options.total)
        assert.equal(settled, expected)
        assert.equal(removed, Math.ceil(options.total / 10))
        assert(attempts.every((n, i) => n === (i % 20 === 0 ? 2 : 1)))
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
