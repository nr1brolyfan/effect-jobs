import { DurableObject } from "cloudflare:workers"
import { Duration, Effect, Match, Metric, Option, Result, Schema } from "effect"
import * as Sqlite from "effect-jobs/DurableObjectSqlite"
import * as Flows from "effect-jobs/DurableObjectSqliteFlow"
import * as Job from "effect-jobs/Job"
import * as JobFlow from "effect-jobs/JobFlow"
import { JobId } from "effect-jobs/JobId"
import * as Queue from "effect-jobs/JobQueue"

const options = { operationResponseBudget: Duration.millis(250) }
const limits = { maxJobs: 1, recoveryLimit: 1 }
// Test cadence: leave enough time to stop and reopen the same local object.
const repairMillis = 4_000
const { parents, children, child, report, reportV2 } = Effect.runSync(
  Effect.gen(function* () {
    const parents = yield* Queue.make("reports")
    const children = yield* Queue.make("parts")
    const child = yield* Job.make({ name: "reports.part", payload: Schema.Int })
    const define = (version: number) =>
      JobFlow.make({
        name: "reports.build",
        version,
        payload: Schema.Int,
        join: "allSucceeded",
        children: {
          part: { job: child, queue: children, result: Schema.NumberFromString }
        }
      })
    const report = yield* define(1)
    const reportV2 = yield* define(2)
    return { parents, children, child, report, reportV2 }
  })
)

const reply = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.runPromise(
    effect.pipe(
      Effect.result,
      Effect.map((outcome) =>
        Response.json(
          Result.match(outcome, {
            onSuccess: (value) => ({ value: value ?? null }),
            onFailure: (error) => ({ error })
          })
        )
      )
    )
  )

class FlowProbe extends DurableObject<{ readonly CRASH_GATE?: boolean }> {
  private readonly epoch = crypto.randomUUID()

  private start(mode: "abort" | "lose" | "replay", definition = report) {
    const storage = this.ctx.storage
    const native: Flows.Storage = {
      sql: storage.sql,
      transaction: (body) => storage.transaction(body),
      transactionSync: (body) => storage.transactionSync(body),
      sync: async () => {
        await storage.sync()
        if (mode === "lose") {
          throw new Error("fixture loses the acknowledgement after storage.sync")
        }
      }
    }
    return Effect.gen(function* () {
      const runtime = yield* Flows.make(native, options)
      return yield* runtime.withTransaction(definition, (enqueue, write) =>
        Effect.gen(function* () {
          yield* write((sql) =>
            sql.exec("INSERT OR IGNORE INTO requests VALUES ('report-1',NULL)")
          )
          const job = yield* enqueue({
            operation: "reports.request",
            operationId: "report-1",
            queue: parents,
            payload: 21
          })
          yield* write((sql) =>
            sql.exec("UPDATE requests SET jobId=? WHERE id='report-1'", job.jobId)
          )
          if (mode === "abort") {
            return yield* Effect.fail("rollback-fixture")
          }
          return job
        })
      )
    })
  }

  private startObserved(mode: "abort" | "lose" | "replay") {
    return Effect.runPromise(
      Effect.gen({ self: this }, function* () {
        const result = yield* Effect.result(this.start(mode))
        const metrics = yield* Metric.snapshot
        const operations = metrics
          .filter((sample) => sample.type === "Counter")
          .map((sample) => ({
            id: sample.id,
            attributes: sample.attributes,
            count: sample.state.count
          }))
        return Response.json({
          ...Result.match(result, {
            onSuccess: (value) => ({ value }),
            onFailure: (error) => ({ error })
          }),
          operations
        })
      }).pipe(Effect.provideService(Metric.MetricRegistry, new Map()))
    )
  }

  private worker(
    native: Flows.Storage = this.ctx.storage,
    workerOptions = options,
    definition = report
  ) {
    const storage = this.ctx.storage
    const record = (stage: string, value: number) =>
      Effect.sync(() => {
        storage.sql.exec("INSERT INTO calls (stage,value) VALUES (?,?)", stage, value)
      })
    return Effect.gen(function* () {
      const runtime = yield* Flows.make(native, workerOptions)
      const handlers = yield* JobFlow.handlers(definition, parents, {
        fanOut: (input, plan) =>
          record("fanOut", input.payload).pipe(
            Effect.as([plan.group("part", [{ key: "double", payload: input.payload }])])
          ),
        children: {
          part: (input) =>
            record(definition === report ? "child" : "child-v2", input.payload).pipe(
              Effect.as(input.payload * 2)
            )
        },
        collect: (input, results) =>
          Effect.gen(function* () {
            const page = yield* results.page({ child: "part", limit: 1 })
            const [entry] = page.entries
            if (entry?._tag !== "Completed" || page.next !== undefined) {
              return yield* Effect.die("expected one complete result")
            }
            const value: number = entry.result
            yield* record("collect", value + input.payload)
          })
      })
      return yield* runtime.worker(handlers, {
        queues: [{ queue: parents }, { queue: children, concurrency: 2 }]
      })
    })
  }

  private drain(role: "parent" | "child", definition = report) {
    return this.worker(this.ctx.storage, options, definition).pipe(
      Effect.flatMap((worker) =>
        worker.drain(role === "parent" ? parents : children, limits)
      )
    )
  }

  private drainObserved(role: "parent" | "child", drops: ReadonlyArray<number>) {
    const storage = this.ctx.storage
    const barriers: Array<{ ordinal: number; calls: number; dropped: boolean }> = []
    const native: Flows.Storage = {
      sql: storage.sql,
      transaction: (body) => storage.transaction(body),
      transactionSync: (body) => storage.transactionSync(body),
      sync: async () => {
        await storage.sync()
        const ordinal = barriers.length + 1
        const dropped = drops.includes(ordinal)
        const { calls } = storage.sql.exec("SELECT COUNT(*) AS calls FROM calls").one()
        if (typeof calls !== "number") {
          throw new Error("expected call count")
        }
        barriers.push({ ordinal, calls, dropped })
        if (dropped) {
          throw new Error("fixture loses the acknowledgement after storage.sync")
        }
      }
    }
    return reply(
      Effect.gen({ self: this }, function* () {
        const worker = yield* this.worker(native)
        const value = yield* Effect.result(
          worker.drain(role === "parent" ? parents : children, limits)
        )
        const metrics = yield* Metric.snapshot
        return {
          barriers,
          drain: Result.match(value, {
            onSuccess: (report) => report,
            onFailure: (error) => error
          }),
          counters: metrics
            .filter((sample) => sample.type === "Counter")
            .filter(
              (sample) =>
                sample.id === "effect_jobs_transition_total" ||
                sample.id === "effect_jobs_operation_total"
            )
            .map((sample) => ({
              id: sample.id,
              attributes: sample.attributes,
              count: sample.state.count
            }))
        }
      }).pipe(
        Effect.provideService(Metric.CurrentMetricAttributes, {
          fixture: "do-not-export"
        }),
        Effect.provideService(Metric.MetricRegistry, new Map())
      )
    )
  }

  private async startAlarmed() {
    const storage = this.ctx.storage
    await storage.setAlarm(Date.now() + repairMillis)
    await storage.sync()
    const result = await Effect.runPromise(this.start("replay"))
    // The first nudge only reduces latency after the durable enqueue.
    await storage.setAlarm(Date.now() + 100)
    await storage.sync()
    return Response.json(result)
  }

  async alarm() {
    const storage = this.ctx.storage
    const firedAt = Date.now()
    const repairAt = firedAt + repairMillis
    // Install the next native wake even if this invocation cannot finish a drain.
    await storage.setAlarm(repairAt)
    await storage.sync()
    const crashGate = this.env.CRASH_GATE === true
    const workerEffect = crashGate
      ? this.worker(
          {
            sql: storage.sql,
            transaction: (body) => storage.transaction(body),
            transactionSync: (body) => storage.transactionSync(body),
            sync: async () => {
              await storage.sync()
              // Only holds the finalization acknowledgement, not claim or plan writes.
              // Persist the gate evidence before parking this native sync caller.
              const cut = storage.sql
                .exec(
                  `INSERT OR IGNORE INTO crashCut (id,epoch,repairAt,jobId)
              SELECT 1, ?, ?, m.childJobId FROM flowMembers m
              JOIN flowRoots r ON r.parentJobId=m.parentJobId JOIN jobs j ON j.jobId=r.parentJobId
              WHERE m.outcome='Completed' AND r.phase='Collect' AND j.state='Pending'
              RETURNING jobId`,
                  this.epoch,
                  repairAt
                )
                .toArray()
              if (cut.length === 1) {
                await storage.sync()
                // A real timer keeps the event in flight. The test stops this host well
                // before either the operation budget or the timer can return.
                await scheduler.wait(20_000)
              }
            }
          },
          { operationResponseBudget: Duration.seconds(10) }
        )
      : this.worker()
    const counts = await Effect.runPromise(
      Effect.gen(function* () {
        const worker = yield* workerEffect
        // Scan children first: the initial alarm sees no children and only fans out.
        // The next one settles children and then sees the runnable parent.
        const parts = yield* worker.drain(children, limits)
        const reports = yield* worker.drain(parents, limits)
        return [parts.claimed, reports.claimed] as const
      }).pipe(Effect.timeout(crashGate ? "15 seconds" : "2 seconds"))
    )
    storage.sql.exec(
      "INSERT INTO alarms (epoch,firedAt,repairAt,children,parents) VALUES (?,?,?,?,?)",
      this.epoch,
      firedAt,
      repairAt,
      ...counts
    )
    await storage.sync()
  }

  fetch(request: Request) {
    const storage = this.ctx.storage
    const url = new URL(request.url)
    return Match.value(url.pathname).pipe(
      Match.when("/flow/ready", () =>
        reply(Flows.make(storage, options).pipe(Effect.asVoid))
      ),
      Match.when("/flow/progress", () =>
        reply(
          Effect.gen(function* () {
            const id = yield* Schema.decodeUnknownEffect(JobId)(
              url.searchParams.get("id")
            )
            const runtime = yield* Flows.make(storage, options)
            return Option.getOrNull(yield* runtime.inspect(report, id))
          })
        )
      ),
      Match.when("/flow/migrate", () => {
        storage.transactionSync(() =>
          storage.sql.exec(`${Flows.ddl}
          CREATE TABLE requests (id TEXT PRIMARY KEY NOT NULL, jobId TEXT REFERENCES jobs(jobId)) STRICT;
          CREATE TABLE calls (seq INTEGER PRIMARY KEY, stage TEXT NOT NULL, value INT NOT NULL) STRICT;
          CREATE TABLE alarms (seq INTEGER PRIMARY KEY, epoch TEXT NOT NULL, firedAt INT NOT NULL, repairAt INT NOT NULL,
            children INT NOT NULL, parents INT NOT NULL) STRICT;
          CREATE TABLE crashCut (id INTEGER PRIMARY KEY CHECK(id=1), epoch TEXT NOT NULL,
            repairAt INT NOT NULL, jobId TEXT NOT NULL) STRICT;`)
        )
        return Response.json(null)
      }),
      Match.when("/flow/abort", () => this.startObserved("abort")),
      Match.when("/flow/start", () => this.startObserved("lose")),
      Match.when("/flow/start-alarmed", () => this.startAlarmed()),
      Match.when("/flow/replay", () => this.startObserved("replay")),
      Match.when("/flow/start-v2", () => reply(this.start("replay", reportV2))),
      Match.when("/flow/drain-parent", () => reply(this.drain("parent"))),
      Match.when("/flow/drain-children", () => reply(this.drain("child"))),
      Match.when("/flow/drain-parent-v2", () => reply(this.drain("parent", reportV2))),
      Match.when("/flow/drain-children-v2", () => reply(this.drain("child", reportV2))),
      Match.whenOr("/flow/observe-parent", "/flow/observe-child", (path) =>
        this.drainObserved(
          path === "/flow/observe-parent" ? "parent" : "child",
          url.searchParams.getAll("drop").map(Number)
        )
      ),
      Match.when("/flow/corrupt-child", () => {
        const mode = url.searchParams.get("mode")
        storage.transactionSync(() => {
          if (mode === "link" || mode === "corrupt-link") {
            storage.sql.exec("UPDATE flowMembers SET childKey='wrong'")
          }
          if (mode !== "link") {
            storage.sql.exec(
              "UPDATE jobs SET policy='null' WHERE jobId IN (SELECT childJobId FROM flowMembers)"
            )
          }
          if (mode === "expired") {
            storage.sql.exec("UPDATE jobs SET leaseExpiresAt=1 WHERE state='Active'")
          }
        })
        return Response.json(null)
      }),
      Match.when("/flow/lifecycle", () =>
        Response.json(
          storage.sql
            .exec(
              "SELECT jobId,state,lifecycleVersion,finalizedAttempts,stalledCount,leaseToken,lastFailureCode FROM jobs"
            )
            .toArray()
        )
      ),
      Match.when("/flow/due", () =>
        Response.json(
          storage.sql
            .exec(
              `SELECT jobId FROM jobs WHERE state='Pending'
           AND availableAt <= CAST(round(unixepoch('subsec') * 1000) AS INTEGER)`
            )
            .toArray()
        )
      ),
      Match.when("/flow/ordinary", () =>
        reply(
          Sqlite.makeStore(storage, 250).claim({
            queue: children.name,
            supportedCatalog: [
              { queue: children.name, name: child.name, version: child.version }
            ],
            leaseToken: crypto.randomUUID()
          })
        )
      ),
      Match.when("/flow/cleanup", () =>
        reply(
          Flows.make(storage, options).pipe(
            Effect.flatMap((runtime) =>
              runtime.cleanupFlows({ roots: 1, memberships: 1 })
            )
          )
        )
      ),
      Match.when("/flow/state", () =>
        Response.json(
          storage.transactionSync(() => ({
            epoch: this.epoch,
            jobs: storage.sql
              .exec("SELECT jobId, state FROM jobs ORDER BY jobId")
              .toArray(),
            requests: storage.sql.exec("SELECT * FROM requests").toArray(),
            roots: storage.sql.exec("SELECT parentJobId,phase FROM flowRoots").toArray(),
            edges: storage.sql
              .exec(
                "SELECT childJobId,outcome,CAST(resultPayload AS TEXT) AS result FROM flowMembers"
              )
              .toArray(),
            calls: storage.sql
              .exec("SELECT stage,value FROM calls ORDER BY seq")
              .toArray()
          }))
        )
      ),
      Match.orElse(() => new Response(null, { status: 404 }))
    )
  }
}

export { FlowProbe }
export default {
  fetch: (request: Request, env: { readonly FLOWS: DurableObjectNamespace<FlowProbe> }) =>
    env.FLOWS.getByName("packed-reports").fetch(request)
}
