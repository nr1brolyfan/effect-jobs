import { DurableObject } from "cloudflare:workers"
import { Cause, Data, DateTime, Duration, Effect, Exit, Layer, Schema } from "effect"
import * as Sqlite from "effect-jobs/DurableObjectSqlite"
import * as Job from "effect-jobs/Job"
import * as JobApi from "effect-jobs/JobApi"
import * as JobGroup from "effect-jobs/JobGroup"
import * as JobProducer from "effect-jobs/JobProducer"
import * as JobQueue from "effect-jobs/JobQueue"
import * as JobStorage from "effect-jobs/JobStorage"
import * as JobWorker from "effect-jobs/JobWorker"
import * as Alarm from "./Alarm.mjs"

interface Bindings {
  readonly INVOICES: DurableObjectNamespace<InvoiceJobs>
}

const responseBudgetMillis = 250

const Invoice = Schema.Struct({
  invoiceId: Schema.String.pipe(Schema.check(Schema.isNonEmpty())),
  amountCents: Schema.Int.pipe(Schema.check(Schema.isGreaterThan(0)))
})

const decodeCommand = Schema.decodeUnknownEffect(
  Schema.Struct({
    operationId: Schema.String,
    payload: Invoice,
    failAfterWrites: Schema.Boolean.pipe(Schema.optional),
    dropNudge: Schema.Boolean.pipe(Schema.optional)
  }),
  { onExcessProperty: "error" }
)

class InjectedRollback extends Data.TaggedError("InjectedRollback")<{}> {}
class InjectedNudgeFailure extends Data.TaggedError("InjectedNudgeFailure")<{}> {}

const snapshots = (storage: DurableObjectStorage) =>
  storage.sql
    .exec(
      `SELECT s.jobId, s.label, s.invoiceCount, j.state, j.finalizedAttempts,
        j.stalledCount, j.lifecycleVersion, j.leaseExpiresAt,
        j.leaseToken IS NOT NULL AS leased, j.finalizationReceipt IS NOT NULL AS settled
       FROM invoice_snapshots s JOIN jobs j ON j.jobId = s.jobId
       ORDER BY s.rowid DESC LIMIT 2`
    )
    .toArray()

const { api, group, producer, reports, queue } = Effect.runSync(
  Effect.gen(function* () {
    const queue = yield* JobQueue.make("invoices")
    const record = yield* Job.make({ name: "invoice.record", payload: Invoice })

    const producer = yield* JobProducer.make("invoice.issue").pipe(
      JobProducer.withSlot("record", record, { queue })
    )

    const snapshot = yield* Job.make({ name: "invoice.snapshot", payload: Schema.String })

    const reports = yield* JobProducer.make("invoice.audit").pipe(
      JobProducer.withSlot("snapshot", snapshot, { queue })
    )

    const group = yield* JobGroup.make("invoices", { record, snapshot })
    const api = yield* JobApi.make("invoice-example").pipe(JobApi.addGroup(group))

    return { api, group, producer, reports, queue }
  })
)

export class InvoiceJobs extends DurableObject<Bindings> {
  private readonly timer = Alarm.make(this.ctx.storage, queue.name)

  constructor(ctx: DurableObjectState, env: Bindings) {
    super(ctx, env)

    // The application runs its migrations on the target object's own storage.
    ctx.storage.transactionSync(() => {
      ctx.storage.sql.exec(Sqlite.ddl)
      ctx.storage.sql.exec(Sqlite.repeatableDdl)

      ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS invoice_snapshots (
          jobId TEXT PRIMARY KEY NOT NULL,
          label TEXT NOT NULL,
          invoiceCount INTEGER NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS invoices (
          operationId TEXT PRIMARY KEY NOT NULL,
          invoiceId TEXT NOT NULL,
          amountCents INTEGER NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS recorded_invoices (
          jobId TEXT PRIMARY KEY NOT NULL,
          invoiceId TEXT NOT NULL,
          amountCents INTEGER NOT NULL
        ) STRICT;
      `)
    })
  }

  private issue(request: Request) {
    const storage = this.ctx.storage
    const timer = this.timer

    return Effect.gen(function* () {
      const body: unknown = yield* Effect.tryPromise(() => request.json())
      const { operationId, payload, failAfterWrites, dropNudge } = yield* decodeCommand(body)
      yield* timer.protect

      const result = yield* Sqlite.withTransaction(storage, responseBudgetMillis, (transaction, write) =>
        Effect.gen(function* () {
          const enqueued = yield* producer.enqueueInTransaction(transaction, {
            slot: "record",
            operationId,
            payload
          })

          if (enqueued._tag === "Inserted") {
            yield* write((sql) => {
              sql.exec(
                "INSERT INTO invoices VALUES (?, ?, ?)",
                operationId,
                payload.invoiceId,
                payload.amountCents
              )
            })

            if (failAfterWrites) {
              return yield* new InjectedRollback()
            }
          }

          return enqueued
        })
      )

      yield* Effect.tryPromise(() => storage.sync())

      // Only the latency optimization is best effort. The repair and the
      // invoice are already durable. Exercise the same failure path locally.
      const nudge = Effect.gen(function* () {
        if (dropNudge) {
          return yield* new InjectedNudgeFailure()
        }

        yield* timer.refresh
      })

      const wake = yield* nudge.pipe(
        Effect.as("acknowledged"),
        Effect.catchCause((cause) =>
          cause.reasons.every(Cause.isFailReason)
            ? Effect.logWarning("Invoice committed; fast wake unconfirmed, relying on the repair alarm").pipe(
                Effect.as("unconfirmed")
              )
            : Effect.failCause(cause)
        )
      )

      return Response.json(result, { headers: { "x-invoice-wake": wake } })
    }).pipe(
      Effect.catchTags({
        InjectedRollback: () => Effect.succeed(Response.json({ _tag: "InjectedRollback" }, { status: 409 }))
      })
    )
  }

  private scheduler() {
    return Sqlite.makeRepeatable(this.ctx.storage, {
      operationResponseBudget: Duration.millis(responseBudgetMillis)
    })
  }

  // Deployment/setup only. Obsolete definitions must not block a wake.
  setup() {
    return Effect.runPromise(
      this.timer.protect.pipe(
        Effect.andThen(this.scheduler()),
        Effect.flatMap((schedule) =>
          schedule.register(
            reports,
            {
              key: "daily-count",
              revision: 1,
              every: Duration.days(1),
              firstAt: DateTime.makeUnsafe("2026-01-01T09:00:00Z")
            },
            { slot: "snapshot", payload: "daily" }
          )
        ),
        Effect.andThen(this.timer.refresh)
      )
    )
  }

  wake() {
    const storage = this.ctx.storage
    const scheduler = this.scheduler()
    const timer = this.timer
    const drain = this.drain().pipe(Effect.tap(timer.refresh))

    return Effect.runPromise(
      Effect.gen(function* () {
        yield* timer.protect
        const schedule = yield* scheduler

        const publication = yield* schedule.tick({ limit: 4 }).pipe(
          Effect.flatMap((page) => {
            const failures = page.filter((item) => item._tag === "Failed")
            const failed = failures.find((item) => item.error.commitKnowledge === "Unknown") ?? failures[0]

            return failed ? Effect.fail(failed.error) : Effect.void
          }),
          Effect.exit
        )

        if (Exit.isFailure(publication) && !publication.cause.reasons.every(Cause.isFailReason)) {
          return yield* Effect.failCause(publication.cause)
        }

        // Drain earlier commits after typed failures. Preserve both causes if both operations fail.
        const drained = yield* Effect.exit(drain)

        if (Exit.isFailure(publication)) {
          return yield* Effect.failCause(
            Exit.isFailure(drained) ? Cause.combine(publication.cause, drained.cause) : publication.cause
          )
        }

        const result = yield* drained

        return {
          claimed: result.claimed,
          snapshots: snapshots(storage)
        }
      })
    )
  }

  override async alarm() {
    await this.wake()
  }

  private drain() {
    const storage = this.ctx.storage

    const handlers = JobGroup.handlers(group, (builder) =>
      Effect.succeed(
        builder
          .handle("record", (input) =>
            Effect.sync(() => {
              storage.sql.exec(
                "INSERT INTO recorded_invoices VALUES (?, ?, ?) ON CONFLICT(jobId) DO NOTHING",
                input.context.jobId,
                input.payload.invoiceId,
                input.payload.amountCents
              )
            })
          )
          .handle("snapshot", (input) =>
            Effect.sync(() => {
              storage.sql.exec(
                "INSERT OR IGNORE INTO invoice_snapshots SELECT ?, ?, count(*) FROM invoices",
                input.context.jobId,
                input.payload
              )
            })
          )
      )
    )

    const jobs = JobStorage.layer({
      store: Sqlite.makeStore(storage, responseBudgetMillis),
      operationResponseBudget: Duration.millis(responseBudgetMillis)
    })

    const worker = JobWorker.layer(api, { queues: [{ queue, concurrency: 1 }] }).pipe(
      Layer.provide(Layer.mergeAll(handlers, jobs))
    )

    return JobWorker.drain(queue, { maxJobs: 1, recoveryLimit: 1 }).pipe(
      Effect.provide(worker),
      Effect.timeout("2 seconds")
    )
  }

  private inspect(operationId: string) {
    const storage = this.ctx.storage
    const { sql } = storage

    // Example oracle. These queries inspect this object's current state directly.
    return storage.transactionSync(() => ({
      invoices: sql
        .exec("SELECT invoiceId, amountCents FROM invoices WHERE operationId = ?", operationId)
        .toArray(),
      jobs: sql
        .exec(
          "SELECT jobId, state FROM jobs WHERE operation = 'invoice.issue' AND operationId = ?",
          operationId
        )
        .toArray(),
      recordings: sql
        .exec(
          `SELECT r.jobId, r.invoiceId, r.amountCents FROM recorded_invoices r
          JOIN jobs j ON r.jobId = j.jobId
          WHERE j.operation = 'invoice.issue' AND j.operationId = ?`,
          operationId
        )
        .toArray(),
      payloadCount: sql.exec<{ count: number }>("SELECT count(*) AS count FROM payloads").one().count
    }))
  }

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url)

    if (request.method === "POST" && url.pathname === "/issue") {
      return Effect.runPromise(this.issue(request))
    }

    if (request.method === "POST" && url.pathname === "/drain") {
      return Response.json(
        await Effect.runPromise(
          this.timer.protect.pipe(Effect.andThen(this.drain()), Effect.tap(this.timer.refresh))
        )
      )
    }

    if (request.method === "GET" && url.pathname === "/alarm") {
      const storage = this.ctx.storage

      return Response.json({
        next: await storage.getAlarm(),
        snapshots: snapshots(storage)
      })
    }

    const operationId = url.searchParams.get("operationId")

    if (request.method === "GET" && url.pathname === "/inspect" && operationId) {
      return Response.json(this.inspect(operationId))
    }

    return new Response(null, { status: 404 })
  }
}

export default {
  async scheduled(_controller: ScheduledController, env: Bindings) {
    await env.INVOICES.getByName("invoice-example").wake()
  },
  async fetch(request: Request, env: Bindings) {
    const invoices = env.INVOICES.getByName("invoice-example")

    // Local qualification only. Do not expose schedule controls publicly.
    if (request.method === "POST" && new URL(request.url).pathname === "/setup") {
      await invoices.setup()

      return Response.json({ registered: true })
    }

    if (request.method === "POST" && new URL(request.url).pathname === "/tick") {
      return Response.json(await invoices.wake())
    }

    return invoices.fetch(request)
  }
}
