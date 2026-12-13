import { DurableObject } from "cloudflare:workers"
import { DateTime, Duration, Effect, Match, Result, Schema } from "effect"
import * as Alarm from "../../../examples/cloudflare-do-sqlite/Alarm.mjs"
import { makeRepeatable, repeatableDdl } from "../../../src/cloudflare/DurableObjectSqlite.js"
import { ddl, storageTime } from "../../../src/internal/do-sqlite/Storage.js"
import { makeStore } from "../../../src/internal/do-sqlite/Store.js"
import { withTransaction } from "../../../src/internal/do-sqlite/Transaction.js"
import * as Job from "../../../src/Job.js"
import { JobPolicyIncompatible } from "../../../src/JobContract.js"
import { JobId } from "../../../src/JobId.js"
import { QueueName } from "../../../src/JobIdentity.js"
import * as JobPolicy from "../../../src/JobPolicy.js"
import * as JobProducer from "../../../src/JobProducer.js"
import * as JobQueue from "../../../src/JobQueue.js"
import * as JobRetryPolicy from "../../../src/JobRetryPolicy.js"
interface Bindings {
  readonly STORE: DurableObjectNamespace<Store>
  readonly OBSERVE: Fetcher
}

const responseBudgetMillis = 250
const legacyResponseBudgetMillis = 100

const Seed = Schema.Struct({
  operationId: Schema.String,
  queue: QueueName,
  artifact: Schema.Literals(["current", "unsupported"]),
  lease: Schema.Literals([
    "short",
    "default",
    "incompatible",
    "reserve-249",
    "reserve-250",
    "reserve-251",
    "overflow"
  ]),
  availableAt: JobPolicy.EpochMillis.pipe(Schema.optional),
  maxStalledCount: Schema.Int,
  maxFinalizedAttempts: Schema.Int
})

const decodeSeed = Schema.decodeUnknownSync(Seed, { onExcessProperty: "error" })
const jobId = Schema.decodeUnknownSync(JobId)
const decodeBoundaryIds = Schema.decodeUnknownSync(Schema.Tuple([JobId, JobId, JobId]))

const RecoveryFault = Schema.Literals(["sql", "fence"])
const decodeRecoveryFault = Schema.decodeUnknownResult(RecoveryFault)

const recoveryFault = (fault: typeof RecoveryFault.Type) => {
  const action = fault === "sql" ? "ABORT, 'fixture second recovery update failed'" : "IGNORE"

  return `
  CREATE TRIGGER fixture_fail_second_recovery BEFORE UPDATE ON jobs
  WHEN OLD.state = 'Active' AND NEW.state = 'Pending' AND OLD.queue = 'invoices'
    AND OLD.operationId IN ('rollback-a', 'rollback-b')
    AND EXISTS (
      SELECT 1 FROM jobs AS peer WHERE peer.queue = OLD.queue AND peer.jobId <> OLD.jobId
        AND peer.operationId IN ('rollback-a', 'rollback-b') AND peer.state = 'Pending'
        AND peer.lifecycleVersion = OLD.lifecycleVersion + 1
    )
  BEGIN SELECT RAISE(${action}); END;
`
}

const observe = async (binding: Fetcher, phase: string, evidence: object) => {
  const response = await binding.fetch("http://observer.local/" + phase, {
    method: "POST",
    body: JSON.stringify(evidence)
  })

  if (!response.ok) {
    throw new Error("fixture observer rejected " + phase)
  }
}

const decodeRecovery = Schema.decodeUnknownResult(
  Schema.Struct({ queue: Schema.Unknown, limit: Schema.Unknown }),
  { onExcessProperty: "error" }
)

const producer = Effect.runSync(
  Effect.gen(function* () {
    const primary = yield* JobQueue.make("invoices")
    const other = yield* JobQueue.make("other")
    const current = yield* Job.make({ name: "invoice.generate", payload: Schema.String })

    const unsupported = yield* Job.make({
      name: "invoice.generate",
      version: 2,
      payload: Schema.String
    })

    return yield* JobProducer.make("invoice.issue").pipe(
      JobProducer.withSlot("current", current, { queues: [primary, other] }),
      JobProducer.withSlot("unsupported", unsupported, { queues: [primary, other] })
    )
  })
)

const seedPolicies = {
  short: { leaseDuration: Duration.millis(1500), attemptTimeout: Duration.millis(100) },
  default: {},
  incompatible: {
    leaseDuration: Duration.millis(200),
    attemptTimeout: Duration.millis(100)
  },
  "reserve-249": {
    leaseDuration: Duration.millis(349),
    attemptTimeout: Duration.millis(100)
  },
  "reserve-250": {
    leaseDuration: Duration.millis(350),
    attemptTimeout: Duration.millis(100)
  },
  "reserve-251": {
    leaseDuration: Duration.millis(351),
    attemptTimeout: Duration.millis(100)
  },
  overflow: { leaseDuration: Duration.millis(JobPolicy.maximumMillis) }
} as const

const json = (body: unknown) =>
  new Response(
    JSON.stringify(body, (_, value: unknown) => (value instanceof Uint8Array ? Array.from(value) : value)),
    { headers: { "content-type": "application/json" } }
  )

export class Store extends DurableObject<Bindings> {
  readonly epoch = crypto.randomUUID()
  readonly calls = { claim: 0, finalize: 0 }
  readonly acknowledgments = { claim: 0, finalize: 0 }
  readonly dropped = { claim: 0, finalize: 0 }

  constructor(ctx: DurableObjectState, env: Bindings) {
    super(ctx, env)
    ctx.storage.sql.exec(ddl)
  }

  override async alarm() {
    const storage = this.ctx.storage
    const timer = Alarm.make(storage, "invoices")
    await Effect.runPromise(timer.protect)

    const scheduler = await Effect.runPromise(
      makeRepeatable(storage, { operationResponseBudget: Duration.millis(responseBudgetMillis) })
    )

    const page = await Effect.runPromise(scheduler.tick({ limit: 1 }))
    await Effect.runPromise(timer.refresh)
    await observe(this.env.OBSERVE, "alarm", { epoch: this.epoch, page, next: await storage.getAlarm() })
  }

  async seed(input: unknown, budget: number) {
    const { operationId, queue, artifact, lease, availableAt, maxStalledCount, maxFinalizedAttempts } =
      decodeSeed(input)

    if (queue !== "invoices" && queue !== "other") {
      throw new Error("unsupported fixture queue")
    }

    const native = this.ctx.storage

    const result = await Effect.runPromise(
      Effect.result(
        withTransaction(native, budget, (tx) =>
          Effect.gen(function* () {
            const policy = yield* JobPolicy.make({
              ...seedPolicies[lease],
              maxStalledCount,
              retry: JobRetryPolicy.fixed(Duration.millis(500)).pipe(
                JobRetryPolicy.maxFinalizedAttempts(maxFinalizedAttempts)
              )
            })

            return yield* producer.enqueueInTransaction(tx, {
              queue,
              slot: artifact,
              operationId,
              payload: "invoice:" + operationId,
              ...(availableAt === undefined ? {} : { availableAt: DateTime.makeUnsafe(availableAt) }),
              policy
            })
          })
        )
      )
    )

    if (Result.isFailure(result)) {
      const error = result.failure

      if (error instanceof JobPolicyIncompatible) {
        return {
          _tag: error._tag,
          reserveMillis: error.reserveMillis,
          requiredMillis: error.requiredMillis
        }
      }

      throw error
    }

    await native.sync()

    return result.success
  }

  state() {
    const native = this.ctx.storage
    const sql = native.sql

    return native.transactionSync(() => ({
      epoch: this.epoch,
      objectId: this.ctx.id.toString(),
      now: Result.getOrThrowWith(storageTime(sql), (failure) => failure),
      calls: this.calls,
      acknowledgments: this.acknowledgments,
      dropped: this.dropped,
      rows: sql.exec("SELECT * FROM jobs ORDER BY jobId").toArray(),
      artifacts: sql
        .exec(
          "SELECT jobId, formatVersion, hex(payload) AS payload, hex(projection) AS projection FROM payloads ORDER BY jobId"
        )
        .toArray()
    }))
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url)

    if (url.pathname === "/state" && request.method === "GET") {
      return json(this.state())
    }

    if (request.method !== "POST") {
      return new Response(null, { status: 405 })
    }

    const body: unknown = await request.json()

    if (url.pathname === "/repeat") {
      const storage = this.ctx.storage
      storage.sql.exec(repeatableDdl)
      let acknowledgements = 0
      let reads = 0

      const scheduler = await Effect.runPromise(
        makeRepeatable(
          {
            sql: {
              exec<Row extends Record<string, SqlStorageValue>>(query: string, ...bindings: unknown[]) {
                const cursor = storage.sql.exec<Row>(query, ...bindings)

                return {
                  one: () => {
                    const row = cursor.one()
                    reads += cursor.rowsRead

                    return row
                  },
                  toArray: () => {
                    const rows = cursor.toArray()
                    reads += cursor.rowsRead

                    return rows
                  }
                }
              }
            },
            transactionSync: (action) => storage.transactionSync(action),
            sync: async () => {
              await storage.sync()

              if (++acknowledgements === 2 && body === "lose") {
                throw new Error("lost after durable publication")
              }
            }
          },
          { operationResponseBudget: Duration.millis(responseBudgetMillis) }
        )
      )

      const id = { key: "invoice", revision: 1 }

      if (body === "protect" || body === "refresh" || body === "repair") {
        const timer = Alarm.make(storage, "invoices", body === "repair" ? 3000 : 120_000)
        await Effect.runPromise(body === "refresh" ? timer.refresh : timer.protect)

        return json(await storage.getAlarm())
      }

      if (body === "backlog" || body === "resume" || body === "tail") {
        if (body === "backlog") {
          storage.sql.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<5000)
            INSERT INTO jobRepeats(key,revision,definition,next_at)
            SELECT printf('bad%04d',i),1,'invalid',1 FROM n`)
        }

        if (body === "tail") {
          storage.sql.exec("UPDATE jobRepeatSweep SET key='bad4999'")
        }

        const [item] = await Effect.runPromise(scheduler.tick({ limit: 1 }))

        return json({ key: item?.key, outcome: item?._tag, reads })
      }

      if (body === "calendar") {
        return json(
          await Effect.runPromise(
            scheduler.register(
              producer,
              { ...id, cron: "0 9 * * *", timeZone: "Europe/Warsaw" },
              { slot: "current", queue: "invoices", payload: "scheduled" }
            )
          )
        )
      }

      if (body === "register") {
        const now = (await Effect.runPromise(scheduler.observe)).observedAt
        const firstAt = DateTime.makeUnsafe(DateTime.toEpochMillis(now) - 60_000)

        const status = await Effect.runPromise(
          scheduler.register(
            producer,
            { ...id, firstAt, every: Duration.days(1) },
            {
              slot: "current",
              queue: "invoices",
              payload: "scheduled"
            }
          )
        )

        return json(status)
      }

      if (body === "cancel") {
        const current = await Effect.runPromise(scheduler.inspect(id.key))

        return json(await Effect.runPromise(scheduler.cancel(current!)))
      }

      if (body === "rollback") {
        storage.sql.exec(`CREATE TRIGGER rejectAdvance BEFORE UPDATE OF next_at ON jobRepeats
          BEGIN SELECT RAISE(IGNORE); END`)
      }

      try {
        return json(await Effect.runPromise(scheduler.tick({ limit: 1 })))
      } finally {
        if (body === "rollback") {
          storage.sql.exec("DROP TRIGGER rejectAdvance")
        }
      }
    }

    if (url.pathname === "/fixture-increment-terminal-version") {
      const id = jobId(body)

      const updated = this.ctx.storage.sql
        .exec<{ jobId: string }>(
          "UPDATE jobs SET lifecycleVersion = lifecycleVersion + 1 WHERE jobId = ? AND state = 'Dead' RETURNING jobId",
          id
        )
        .one()

      return json(updated.jobId)
    }

    if (url.pathname === "/fixture-corrupt-policy") {
      const updated = this.ctx.storage.sql
        .exec<{ jobId: string }>(
          "UPDATE jobs SET policy = ? WHERE jobId = ? RETURNING jobId",
          "null",
          jobId(body)
        )
        .one()

      return json(updated.jobId)
    }

    if (url.pathname === "/seed") {
      return json(await this.seed(body, responseBudgetMillis))
    }

    if (url.pathname === "/fixture-seed-legacy") {
      return json(await this.seed(body, legacyResponseBudgetMillis))
    }

    if (url.pathname === "/fixture-fail-second-recovery") {
      const fault = decodeRecoveryFault(body)

      if (Result.isFailure(fault)) {
        return new Response(null, { status: 400 })
      }

      this.ctx.storage.sql.exec(recoveryFault(fault.success))

      return json("installed")
    }

    const native = this.ctx.storage
    const drop = url.searchParams.get("ack") === "drop"
    const failClock = url.searchParams.get("clock") === "unavailable"

    const heldOperation = url.searchParams.has("hold-sync")
      ? Match.value(url.pathname).pipe(
          Match.when("/claim", () => "claim" as const),
          Match.when("/finalize", () => "finalize" as const),
          Match.when("/reconcile-claim", () => "reconcile-claim" as const),
          Match.when("/reconcile-finalization", () => "reconcile-finalization" as const),
          Match.orElse(() => undefined)
        )
      : undefined

    const observer = this.env.OBSERVE
    const observation = { operation: heldOperation, objectId: this.ctx.id.toString() }
    let barrierPhase = "not-started"
    let dropPhase: string | undefined
    const boundaryIds = url.pathname === "/fixture-recover-at-boundary" ? decodeBoundaryIds(body) : undefined
    let sampledNow: number | undefined

    const operationToAck =
      url.pathname === "/claim" ? "claim" : url.pathname === "/finalize" ? "finalize" : undefined

    const store = makeStore(
      {
        transactionSync: (body) => native.transactionSync(body),
        sync: async () => {
          barrierPhase = "started"
          await native.sync()
          barrierPhase = "native-fulfilled"

          if (heldOperation !== undefined) {
            await observe(observer, "sync-held", observation)
            barrierPhase = "released"
          }

          if (operationToAck !== undefined) {
            this.acknowledgments[operationToAck]++

            if (drop) {
              this.dropped[operationToAck]++
            }
          }

          if (drop) {
            // Preserve the fixture's distinction between held and unheld barriers.
            dropPhase = heldOperation === undefined ? "not-started" : barrierPhase
            throw new Error("fixture lost the acknowledgment after native sync")
          }
        },
        sql: {
          exec<Row extends Record<string, SqlStorageValue>>(query: string, ...bindings: unknown[]) {
            if (failClock && query.includes("unixepoch('subsec')")) {
              return native.sql.exec<Row>("SELECT * FROM fixture_missing_clock")
            }

            const cursor = native.sql.exec<Row>(query, ...bindings)

            if (boundaryIds === undefined || !query.includes("unixepoch('subsec')")) {
              return cursor
            }

            return {
              toArray: () => cursor.toArray(),
              one: () => {
                const row = cursor.one()
                const now = row.now

                if (typeof now !== "number") {
                  throw new Error("fixture expected SQLite time")
                }

                sampledNow = now

                boundaryIds.forEach((id, index) => {
                  native.sql
                    .exec(
                      `UPDATE jobs SET leaseExpiresAt = ? WHERE jobId = ?
                    AND state = 'Active' AND queue = 'invoices' RETURNING jobId`,
                      now + index - 1,
                      id
                    )
                    .one()
                })

                return row
              }
            }
          }
        }
      },
      responseBudgetMillis
    )

    const operation: Response | Effect.Effect<unknown, { readonly _tag: string }> = Match.value(
      url.pathname
    ).pipe(
      Match.when("/claim", () => {
        this.calls.claim++

        return store.claim(body)
      }),
      Match.when("/reconcile-claim", () => store.reconcileClaim(body)),
      Match.when("/release", () => store.release(body, "BeforeExecution")),
      Match.when("/finalize", () => {
        this.calls.finalize++

        return store.finalize(body)
      }),
      Match.when("/reconcile-finalization", () => store.reconcileFinalization(body)),
      Match.when("/fixture-recover-at-boundary", () => store.recoverExpired("invoices", 3)),
      Match.when("/recover", () => {
        const recovery = decodeRecovery(body)

        return Result.isSuccess(recovery)
          ? store.recoverExpired(recovery.success.queue, recovery.success.limit)
          : new Response(null, { status: 400 })
      }),
      Match.orElse(() => new Response(null, { status: 404 }))
    )

    if (operation instanceof Response) {
      return operation
    }

    const result = await Effect.runPromise(Effect.result(operation))

    const response = json(
      Result.match(result, {
        onSuccess: (value) => (boundaryIds === undefined ? value : { count: value, sampledNow }),
        onFailure: (error) => ({
          _tag: error._tag,
          ...("reason" in error ? { reason: error.reason } : {}),
          ...("commitKnowledge" in error ? { commitKnowledge: error.commitKnowledge } : {}),
          ...(error instanceof JobPolicyIncompatible
            ? { requiredMillis: error.requiredMillis, reserveMillis: error.reserveMillis }
            : {})
        })
      })
    )

    if (heldOperation !== undefined) {
      // Snapshot at construction in the DO, before the output gate can delay HTTP.
      await observe(observer, "response-created", {
        ...observation,
        barrierPhase,
        dropPhase
      })
    }

    return response
  }
}

export default {
  fetch: (request: Request, env: Bindings) => env.STORE.getByName("qualification-jobs").fetch(request)
}
