import type { DurableObjectStorage } from "@cloudflare/workers-types"
import { SandboxView } from "@effect-jobs/playground-contracts/Sandbox"
import { Clock, DateTime, Duration, Effect, Layer, Match, Schema } from "effect"
import * as Sqlite from "effect-jobs/DurableObjectSqlite"
import * as JobApi from "effect-jobs/JobApi"
import { recoveryMarginMillis } from "effect-jobs/JobLifecycle"
import * as Policy from "effect-jobs/JobPolicy"
import * as Retry from "effect-jobs/JobRetryPolicy"
import * as Storage from "effect-jobs/JobStorage"
import * as Worker from "effect-jobs/JobWorker"
import * as Traffic from "../src/demo/Traffic.js"
import * as Provider from "../src/providers/FakeProvider.js"
import * as Definitions from "../src/scenarios/Definitions.js"
import * as Handlers from "../src/scenarios/Handlers.js"
import * as Plan from "../src/scenarios/Plan.js"
import { keysLayer } from "../src/scenarios/PrivateDocument.js"

const day = 86_400_000
const budget = 250
const view = Schema.decodeUnknownSync(SandboxView)

export const initialize = (storage: DurableObjectStorage) =>
  storage.transactionSync(() => {
    storage.sql.exec(Sqlite.ddl)

    storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS cycles (
        generation INTEGER PRIMARY KEY, expires INTEGER NOT NULL, sequence INTEGER NOT NULL,
        published INTEGER NOT NULL, nextAt INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS orders (
        jobId TEXT PRIMARY KEY REFERENCES jobs(jobId) ON DELETE CASCADE,
        generation INTEGER NOT NULL, customer TEXT NOT NULL, store TEXT NOT NULL,
        orderId TEXT NOT NULL, marker TEXT, source TEXT,
        invocations INTEGER NOT NULL DEFAULT 0, accepted INTEGER NOT NULL DEFAULT 0,
        UNIQUE(generation,marker)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS byGeneration ON orders(generation,jobId);
      CREATE INDEX IF NOT EXISTS bySource ON orders(source);
      CREATE TABLE IF NOT EXISTS signing (id INTEGER PRIMARY KEY, secret BLOB NOT NULL) STRICT;
    `)

    if (!storage.sql.exec("SELECT id FROM signing").toArray().length) {
      storage.sql.exec("INSERT INTO signing VALUES(1,?)", crypto.getRandomValues(new Uint8Array(32)))
    }

    return storage.sql.exec<{ secret: ArrayBuffer }>("SELECT secret FROM signing WHERE id=1").one().secret
  })

const sandbox = (generation: number, expiresAt: number) =>
  view({
    ref: { sandboxId: `edge-${generation}`, generation },
    expiresAt,
    capabilities: {
      runScenario: false,
      resetSandbox: false,
      retryJob: false,
      cancelJob: false,
      redriveJob: false
    }
  })

export const current = (sql: Sqlite.SqlStorage) => {
  const row = sql
    .exec<{ generation: number; expires: number }>(
      "SELECT generation,expires FROM cycles WHERE published=1 ORDER BY generation DESC LIMIT 1"
    )
    .toArray()[0]

  return row && row.expires > Date.now() ? sandbox(row.generation, row.expires) : undefined
}

// The producer tuple is unique and the projection must still match its original bytes.
const provider = (storage: DurableObjectStorage) =>
  Layer.succeed(
    Provider.FakeProvider,
    Provider.FakeProvider.of({
      inspect: (identity) =>
        Effect.sync(() => {
          const p = identity.producer

          const row = storage.sql
            .exec<{ accepted: number; invocations: number }>(
              `SELECT accepted,invocations FROM orders JOIN jobs USING(jobId)
      WHERE generation=? AND operation=? AND operationId=? AND slot=?`,
              identity.sandbox.generation,
              p.operation,
              p.operationId,
              p.slot
            )
            .toArray()[0]

          return row && row.invocations
            ? {
                source: "mock" as const,
                invocations: row.invocations,
                accepted: !!row.accepted,
                effects: row.accepted ? (1 as const) : (0 as const)
              }
            : undefined
        }),
      execute: (command) =>
        Effect.gen(function* () {
          const p = command.producer

          const failure = storage.transactionSync(() => {
            const row = storage.sql
              .exec<{ jobId: string; accepted: number; invocations: number }>(
                `SELECT orders.jobId,accepted,invocations FROM orders JOIN jobs USING(jobId) JOIN payloads USING(jobId)
        WHERE generation=? AND operation=? AND operationId=? AND slot=? AND projection=?`,
                command.sandbox.generation,
                p.operation,
                p.operationId,
                p.slot,
                command.semanticProjection
              )
              .toArray()[0]

            if (!row) {
              return new Provider.PayloadConflict()
            }

            const result = row.accepted
              ? undefined
              : Match.value(command.behavior).pipe(
                  Match.when("dead", () => new Provider.TerminalRejected()),
                  Match.when("isolated", () => new Provider.ReviewRequired()),
                  Match.when("accepted-response-lost", () => new Provider.ResponseLost()),
                  Match.when("retry-then-success", () =>
                    row.invocations === 0 ? new Provider.RetryRejected() : undefined
                  ),
                  Match.when("success", () => undefined),
                  Match.exhaustive
                )

            storage.sql.exec(
              "UPDATE orders SET invocations=invocations+1,accepted=? WHERE jobId=?",
              !result || result instanceof Provider.ResponseLost ? 1 : 0,
              row.jobId
            )

            return result
          })

          yield* Effect.promise(() => storage.sync())

          if (failure) {
            return yield* failure
          }
        })
    })
  )

const seed = ["success", "dead", "isolated", "retry-then-success", "success"] as const
type Cycle = { generation: number; expires: number; sequence: number; published: number; nextAt: number }

const publishBatch = (
  storage: DurableObjectStorage,
  definitions: Definitions.Setup,
  c: Cycle,
  now: number,
  source?: string
) =>
  Effect.gen(function* () {
    const ref = sandbox(c.generation, c.expires).ref
    const index = source ? 1 : c.sequence
    const batch = Traffic.batch(index)

    const planned = yield* Plan.plan(
      {
        sandbox: ref,
        requestId: `seed-${index}`,
        scenario: "success",
        count: source ? 1 : index < seed.length ? 6 : batch.jobs.length
      },
      ref,
      index
    )

    yield* Sqlite.withTransaction(storage, budget, (tx, write) =>
      Effect.gen(function* () {
        for (const job of planned) {
          const profile = batch.jobs[job.payload.sequence - 1]
          const behavior = source ? "success" : (seed[index] ?? profile!.behavior)
          const payload = { ...job.payload, behavior }

          const policy = yield* Policy.make({
            retry: Retry.fixed(Duration.millis(index < seed.length ? 60000 : profile!.retryMillis))
          })

          const producer = yield* definitions.makeProducer(policy)
          const delay = index < seed.length ? (index === 4 ? 120000 : 0) : profile!.waitMillis

          const input = {
            operationId: source ? `correction-${source}` : job.producer.operationId,
            availableAt: DateTime.makeUnsafe(now + delay)
          }

          const result =
            job.workload === "private-data-export"
              ? yield* producer.enqueueInTransaction(tx, {
                  ...input,
                  slot: job.workload,
                  payload: Plan.exportPayload(payload)
                })
              : yield* producer.enqueueInTransaction(tx, { ...input, slot: job.workload, payload })

          const marker = source
            ? "replacement"
            : index === 1 && payload.sequence === 1
              ? "original"
              : index === 0 && job.workload === "private-data-export"
                ? "encrypted"
                : null

          yield* write((sql) =>
            sql.exec(
              `INSERT INTO orders(jobId,generation,customer,store,orderId,marker,source) VALUES(?,?,?,?,?,?,?)`,
              result.jobId,
              c.generation,
              payload.actor,
              payload.tenant,
              payload.order,
              marker,
              source ?? null
            )
          )
        }

        if (!source) {
          yield* write((sql) =>
            sql.exec(
              "UPDATE cycles SET sequence=sequence+1,nextAt=? WHERE generation=?",
              now + batch.afterMillis,
              c.generation
            )
          )
        }
      })
    )

    yield* Effect.promise(() => storage.sync())
  }).pipe(Effect.provideService(Definitions.Definitions, definitions))

export const tick = (storage: DurableObjectStorage, definitions: Definitions.Setup, invalidate: () => void) =>
  Effect.gen(function* () {
    const sql = storage.sql
    const now = yield* Clock.currentTimeMillis

    // Keep serving the previous generation while its replacement is preparing.
    storage.transactionSync(() => {
      const latest = sql.exec<Cycle>("SELECT * FROM cycles ORDER BY generation DESC LIMIT 1").toArray()[0]

      if (!latest || (latest.published && latest.expires <= now + 600000)) {
        sql.exec("INSERT INTO cycles VALUES(?,?,0,0,0)", (latest?.generation ?? 0) + 1, now + day)
      }

      sql.exec(
        "UPDATE cycles SET expires=? WHERE generation=(SELECT max(generation) FROM cycles WHERE published=1) AND expires<=?",
        now + 600000,
        now
      )

      const retired = sql
        .exec<{ jobId: string }>(`SELECT jobId FROM orders JOIN jobs USING(jobId)
        WHERE generation<(SELECT max(generation) FROM cycles WHERE published=1)
        AND state IN ('Completed','Isolated','Dead','Cancelled') LIMIT 50`)
        .toArray()

      for (const row of retired) {
        sql.exec("DELETE FROM payloads WHERE jobId=?", row.jobId)
        sql.exec("DELETE FROM jobs WHERE jobId=?", row.jobId)
      }

      sql.exec(
        "DELETE FROM cycles WHERE generation<(SELECT max(generation) FROM cycles WHERE published=1) AND NOT EXISTS(SELECT 1 FROM orders WHERE generation=cycles.generation)"
      )
    })

    const cycle = sql.exec<Cycle>("SELECT * FROM cycles ORDER BY generation DESC LIMIT 1").one()
    // Pace the daily write budget across the day, leaving a burst for live viewers.
    const allowance = seed.length + 20 + Math.floor(Math.max(0, now + day - cycle.expires) / 120000)

    const enqueue =
      cycle.sequence < seed.length || (cycle.published && cycle.nextAt <= now && cycle.sequence < allowance)

    if (enqueue) {
      invalidate()
      yield* publishBatch(storage, definitions, cycle, now)
    }

    if (
      cycle.published &&
      !enqueue &&
      !sql
        .exec(
          `SELECT jobId FROM jobs WHERE
      (state IN ('Pending','RetryScheduled') AND availableAt<=?) OR
      (state='Active' AND leaseExpiresAt<=?) LIMIT 1`,
          now,
          now - recoveryMarginMillis
        )
        .toArray().length
    ) {
      return { published: true, changed: false }
    }

    invalidate()
    const api = yield* JobApi.make(definitions.group.name).pipe(JobApi.addGroup(definitions.group))

    const queues = Array.from(
      new Map(definitions.routes.map((route) => [route.queue.name, route.queue])).values()
    )

    const worker = Worker.layer(api, { queues: queues.map((queue) => ({ queue, concurrency: 1 })) }).pipe(
      Layer.provide(Handlers.layerNoDeps),
      Layer.provide(
        Storage.layer({
          store: Sqlite.makeStore(storage, budget),
          operationResponseBudget: Duration.millis(budget)
        })
      ),
      Layer.provide(provider(storage)),
      Layer.provide(keysLayer),
      Layer.provide(Layer.succeed(Definitions.Definitions, definitions))
    )

    yield* Effect.forEach(queues, (queue) => Worker.drain(queue, { maxJobs: 4, recoveryLimit: 2 }), {
      discard: true
    }).pipe(Effect.provide(worker))

    if (!cycle.published) {
      const markers = sql
        .exec<{ marker: string; jobId: string; state: string; accepted: number; invocations: number }>(
          `SELECT marker,jobId,state,accepted,invocations FROM orders JOIN jobs USING(jobId)
        WHERE generation=? AND marker IS NOT NULL`,
          cycle.generation
        )
        .toArray()

      const original = markers.find((row) => row.marker === "original")
      const replacement = markers.find((row) => row.marker === "replacement")

      if (original?.state === "Dead" && original.invocations > 0 && !original.accepted && !replacement) {
        yield* publishBatch(storage, definitions, cycle, now, original.jobId)
      }

      if (
        cycle.sequence >= seed.length - 1 &&
        replacement?.state === "Completed" &&
        markers.some((row) => row.marker === "encrypted" && row.state === "Completed")
      ) {
        sql.exec("UPDATE cycles SET published=1,expires=? WHERE generation=?", now + day, cycle.generation)
      }
    }

    yield* Effect.promise(() => storage.sync())

    return { published: cycle.published === 1, changed: true }
  })
