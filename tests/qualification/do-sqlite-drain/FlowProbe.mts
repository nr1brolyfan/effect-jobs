import { DurableObject } from "cloudflare:workers"
import { Duration, Effect, Match, Option, Result, Schema } from "effect"
import * as SqliteFlow from "../../../src/cloudflare/DurableObjectSqliteFlow.js"
import * as Job from "../../../src/Job.js"
import { define } from "../../../src/FailureCode.js"
import * as JobFlow from "../../../src/JobFlow.js"
import { JobId } from "../../../src/JobId.js"
import { decodeJobPayload } from "../../../src/JobPayloadCodec.js"
import * as JobProducer from "../../../src/JobProducer.js"
import * as Queue from "../../../src/JobQueue.js"
import * as Lifecycle from "../../../src/JobLifecycle.js"
import {
  flowDdl,
  makePublication,
  rootTransaction
} from "../../../src/internal/do-sqlite/Flow.js"
import { makeFlowCleanup } from "../../../src/internal/do-sqlite/FlowCleanup.js"
import { readyFlow } from "../../../src/internal/do-sqlite/FlowReadiness.js"
import { makeFlowSettlement } from "../../../src/internal/do-sqlite/FlowSettlement.js"
import { makeFlowWorker } from "../../../src/internal/do-sqlite/FlowWorker.js"
import { ddl } from "../../../src/internal/do-sqlite/Storage.js"
import { snapshot as decodeStoredSnapshot } from "../../../src/internal/do-sqlite/Store.js"
import { makePlan } from "../../../src/internal/flow/Plan.js"
import { encodeResult } from "../../../src/internal/flow/Results.js"
import { validateClaimArtifact } from "../../../src/internal/lifecycle/Artifacts.js"

const budget = 250
const codes = define({ rejected: "fixture_rejected", retry: "fixture_retry" })
const renderItems = [
  { key: "a", payload: "first" },
  { key: "b", payload: "second" }
] as const
const renderValue = (payload: string) => (payload === "first" ? 11 : 22)
const respond = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.runPromise(
    effect.pipe(
      Effect.result,
      Effect.map((result) =>
        Response.json(
          Result.match(result, {
            onSuccess: (success) => ({ _tag: "Success", success: success ?? null }),
            onFailure: (failure) => ({ _tag: "Failure", failure })
          })
        )
      )
    )
  )
const { parents, root, flow, strictFlow, producer } = Effect.runSync(
  Effect.gen(function* () {
    const parents = yield* Queue.make("flow-parents")
    const children = yield* Queue.make("flow-children")
    const root = yield* Job.make({ name: "flows.root", payload: Schema.String })
    const child = yield* Job.make({ name: "flows.child", payload: Schema.String })
    const options = {
      name: root.name,
      payload: root.payload,
      children: {
        render: { job: child, queue: children, result: Schema.NumberFromString }
      }
    }
    const flow = yield* JobFlow.make(options)
    const strictFlow = yield* JobFlow.make({ ...options, join: "allSucceeded" })
    const producer = yield* JobProducer.make("flows.submit").pipe(
      JobProducer.withSlot("root", root, { queue: parents })
    )
    return { parents, root, flow, strictFlow, producer }
  })
)

export class FlowProbe extends DurableObject<object> {
  private readonly epoch = crypto.randomUUID()

  constructor(ctx: DurableObjectState, env: object) {
    super(ctx, env)
    ctx.storage.transactionSync(() => {
      const { sql } = ctx.storage
      if (
        sql.exec("SELECT name FROM sqlite_master WHERE name='flowRoots'").toArray()
          .length === 0
      ) {
        sql.exec(ddl)
        sql.exec(flowDdl)
        sql.exec("CREATE TABLE flowDomain (request TEXT PRIMARY KEY NOT NULL) STRICT")
        sql.exec(
          "CREATE TABLE flowHolds (jobId TEXT PRIMARY KEY NOT NULL REFERENCES jobs(jobId) ON DELETE RESTRICT) STRICT"
        )
        sql.exec(`CREATE TABLE flowCalls (
          ordinal INTEGER PRIMARY KEY, phase TEXT NOT NULL, jobId TEXT NOT NULL, detail TEXT NOT NULL
        ) STRICT`)
      }
    })
  }

  private inspect() {
    const { sql } = this.ctx.storage
    return this.ctx.storage.transactionSync(() => ({
      epoch: this.epoch,
      jobs: sql.exec("SELECT * FROM jobs ORDER BY operation, slot").toArray(),
      payloads: sql
        .exec(`SELECT jobId, CAST(payload AS TEXT) AS payload,
          CAST(projection AS TEXT) AS projection FROM payloads ORDER BY jobId`)
        .toArray(),
      roots: sql.exec("SELECT * FROM flowRoots").toArray(),
      members: sql
        .exec(`SELECT parentJobId, childJobId, alias, childKey, ordinal,
        resultRequired, outcome, resultFormat, CAST(resultPayload AS TEXT) AS resultPayload,
        CAST(resultProjection AS TEXT) AS resultProjection FROM flowMembers ORDER BY ordinal`)
        .toArray(),
      domain: sql.exec("SELECT * FROM flowDomain ORDER BY request").toArray(),
      holds: sql.exec("SELECT jobId FROM flowHolds ORDER BY jobId").toArray(),
      calls: sql
        .exec("SELECT phase,jobId,detail FROM flowCalls ORDER BY ordinal")
        .toArray()
    }))
  }

  private enqueue(
    mode: "abort" | "commit" | "conflict" | "strict",
    operationId = "same-operation"
  ) {
    const storage = this.ctx.storage
    return rootTransaction(
      mode === "conflict" || mode === "strict" ? "allSucceeded" : "allSettled"
    )(storage, budget, (tx, write) =>
      Effect.gen(function* () {
        yield* write((sql) =>
          sql.exec("INSERT INTO flowDomain VALUES (?) ON CONFLICT DO NOTHING", mode)
        )
        const enqueue = producer.enqueueInTransaction(tx, {
          slot: "root",
          operationId,
          payload: "parent"
        })
        const result =
          mode === "conflict"
            ? yield* Effect.catchTags(enqueue, {
                JobIntegrityConflict: () => Effect.void
              })
            : yield* enqueue
        return mode === "abort" ? yield* Effect.fail("abort-domain") : result
      })
    ).pipe(
      Effect.tap(() => Effect.promise(() => storage.sync())),
      Effect.result,
      Effect.map(
        Result.match({
          onFailure: (failure) => ({ _tag: "Failure", failure }),
          onSuccess: (success) => ({ _tag: "Success", success })
        })
      )
    )
  }

  private completeWhileReconciling<A, E>(id: string, reconcile: Effect.Effect<A, E>) {
    return Effect.gen({ self: this }, function* () {
      const storage = this.ctx.storage
      const { store } = makeFlowSettlement(storage, budget)
      const claim = yield* store.claim({
        queue: parents.name,
        leaseToken: crypto.randomUUID(),
        supportedCatalog: [
          { queue: parents.name, name: root.name, version: root.version }
        ]
      })
      if (claim._tag !== "Claimed" || claim.claim.ownership.jobId !== id) {
        return yield* Effect.die("expected to own the parent in Collect")
      }
      const finalized = yield* store.finalize({
        ownership: claim.claim.ownership,
        before: claim.claim.snapshot,
        finalization: Lifecycle.JobFinalizations.Complete()
      })
      yield* Effect.sync(() =>
        storage.sql.exec(
          "UPDATE jobs SET completedAt=1, createdAt=1, updatedAt=1 WHERE jobId=?",
          id
        )
      )
      const cleanup = makeFlowCleanup(storage).cleanupFlows({ roots: 1, memberships: 2 })
      const protectedCleanup = yield* cleanup
      const exact = yield* reconcile
      yield* Effect.sync(() =>
        storage.sql.exec("UPDATE flowRoots SET reconcileUntil=0 WHERE parentJobId=?", id)
      )
      const expiredCleanup = yield* cleanup
      return { finalized, protectedCleanup, exact, expiredCleanup }
    })
  }

  private publish(empty: boolean, checkWindow = false) {
    return Effect.gen({ self: this }, function* () {
      const storage = this.ctx.storage
      const claim = yield* makeFlowSettlement(storage, budget).store.claim({
        queue: parents.name,
        leaseToken: crypto.randomUUID(),
        supportedCatalog: [
          { queue: parents.name, name: root.name, version: root.version }
        ]
      })
      if (claim._tag !== "Claimed") {
        return yield* Effect.die("expected an owned parent")
      }
      const { ownership } = claim.claim
      const plan = makePlan(flow.children)
      const children = yield* plan.prepare(
        ownership.jobId,
        empty ? [] : [plan.builder.group("render", renderItems)]
      )
      let loseAck = !empty || checkWindow
      const publication = makePublication(
        {
          sql: storage.sql,
          transactionSync: (run) => storage.transactionSync(run),
          sync: async () => {
            await storage.sync()
            if (loseAck) {
              loseAck = false
              throw new Error("synthetic loss after native sync")
            }
          }
        },
        checkWindow ? 2_000 : budget
      )
      const command = yield* publication(ownership, children)
      if (empty) {
        const applied = yield* command.write
        if (checkWindow) {
          return {
            applied,
            cleanup: yield* this.completeWhileReconciling(
              ownership.jobId,
              command.reconcile
            )
          }
        }
        return { applied }
      }

      // The second edge fails after the first child and its payload were inserted.
      yield* Effect.sync(() =>
        storage.sql.exec(`CREATE TRIGGER reject_second_edge
        BEFORE INSERT ON flowMembers WHEN NEW.ordinal=1
        BEGIN SELECT RAISE(ABORT, 'fixture rollback'); END;`)
      )
      const rolledBack = yield* command.write
      const stillOwned = yield* command.reconcile
      const afterRollback = this.inspect()
      yield* Effect.sync(() => storage.sql.exec("DROP TRIGGER reject_second_edge"))

      const other = yield* publication(ownership, children)
      const lostAck = yield* command.write
      const applied = yield* command.reconcile
      const unrelated = yield* other.reconcile
      const staleWrite = yield* Effect.result(other.write)
      return {
        rolledBack,
        stillOwned,
        afterRollback,
        lostAck,
        applied,
        unrelated,
        staleWrite
      }
    })
  }

  private settle(
    mode:
      | "complete"
      | "last-with-loss"
      | "dead"
      | "retry"
      | "expire"
      | "cleanup-with-loss",
    retryFloorWins = true
  ) {
    return Effect.gen({ self: this }, function* () {
      const storage = this.ctx.storage
      let loseAck = false
      const settlement = makeFlowSettlement(
        {
          sql: storage.sql,
          transactionSync: (run) => storage.transactionSync(run),
          sync: async () => {
            await storage.sync()
            if (loseAck) {
              loseAck = false
              throw new Error("synthetic loss after native sync")
            }
          }
        },
        mode === "cleanup-with-loss" ? 2_000 : budget
      )
      const binding = flow.children.render
      const claim = yield* settlement.store.claim({
        queue: binding.queue.name,
        leaseToken: crypto.randomUUID(),
        supportedCatalog: [
          {
            queue: binding.queue.name,
            name: binding.job.name,
            version: binding.job.version
          }
        ]
      })
      if (claim._tag !== "Claimed") {
        return yield* Effect.die("expected an owned child")
      }
      const { ownership, snapshot } = claim.claim
      if (mode === "expire") {
        // Force just this lease to be due at the stall limit, not a second scheduler.
        yield* Effect.sync(() =>
          storage.sql.exec(
            "UPDATE jobs SET leaseExpiresAt=1, stalledCount=? WHERE jobId=?",
            snapshot.policy.maxStalledCount,
            ownership.jobId
          )
        )
        const recovered = yield* settlement.store.recoverExpired(binding.queue.name, 1)
        return { recovered, childId: ownership.jobId }
      }
      if (mode === "dead" || mode === "retry") {
        // The default fixed policy masks both tiny offsets in the receipt-only case.
        const retryNotBefore = snapshot.updatedAt + (retryFloorWins ? 60_000 : 1)
        const request = {
          ownership,
          before: snapshot,
          finalization:
            mode === "dead"
              ? Lifecycle.JobFinalizations.Dead({ code: codes.rejected })
              : Lifecycle.JobFinalizations.Retry({ code: codes.retry, retryNotBefore })
        }
        loseAck = mode === "retry"
        const applied = yield* settlement.store.finalize(request)
        if (mode === "dead") {
          return { applied, childId: ownership.jobId }
        }
        const alternative = {
          ...request,
          finalization: Lifecycle.JobFinalizations.Retry({
            code: codes.retry,
            retryNotBefore: retryNotBefore + 1
          })
        }
        const exact = yield* settlement.store.reconcileFinalization(request)
        const different = yield* settlement.store.reconcileFinalization(alternative)
        const evidence = {
          applied,
          exact,
          different,
          childId: ownership.jobId,
          retryNotBefore
        }
        if (retryFloorWins) {
          return evidence
        }
        const observed = yield* Effect.fromResult(
          decodeStoredSnapshot(
            storage.sql.exec("SELECT * FROM jobs WHERE jobId=?", ownership.jobId).one()
          )
        )
        const originalPlan = yield* Effect.fromResult(
          Lifecycle.finalize(
            snapshot,
            ownership,
            request.finalization,
            observed.updatedAt
          )
        )
        const alternativePlan = yield* Effect.fromResult(
          Lifecycle.finalize(
            snapshot,
            ownership,
            alternative.finalization,
            observed.updatedAt
          )
        )
        return { ...evidence, observed, originalPlan, alternativePlan }
      }

      const prepared = yield* Effect.fromResult(validateClaimArtifact(claim.claim))
      const payload = yield* decodeJobPayload(binding.job.payload, prepared.encoded)
      const encoded = yield* encodeResult(binding.result, renderValue(payload))
      const request = {
        ownership,
        before: snapshot,
        finalization: Lifecycle.JobFinalizations.Complete()
      }
      if (mode === "cleanup-with-loss") {
        const row = storage.sql
          .exec("SELECT parentJobId FROM flowMembers WHERE childJobId=?", ownership.jobId)
          .one()
        if (!Schema.is(JobId)(row.parentJobId)) {
          return yield* Effect.die("expected a linked parent")
        }
        // The older publication must not be the evidence keeping this root alive.
        storage.sql.exec(
          "UPDATE flowRoots SET reconcileUntil=0 WHERE parentJobId=?",
          row.parentJobId
        )
        loseAck = true
        const applied = yield* settlement.finalizeResult(request, encoded)
        return {
          applied,
          cleanup: yield* this.completeWhileReconciling(
            row.parentJobId,
            settlement.reconcileResult(request, encoded)
          )
        }
      }
      if (mode === "complete") {
        const missing = yield* Effect.result(settlement.store.finalize(request))
        const applied = yield* settlement.finalizeResult(request, encoded)
        return { missing, applied, childId: ownership.jobId }
      }

      yield* Effect.sync(() =>
        storage.sql.exec(`CREATE TRIGGER reject_join
        BEFORE UPDATE OF phase ON flowRoots WHEN NEW.phase='Collect'
        BEGIN SELECT RAISE(ABORT, 'fixture rollback'); END;`)
      )
      const rolledBack = yield* settlement.finalizeResult(request, encoded)
      const afterRollback = this.inspect()
      const retryable = yield* settlement.reconcileResult(request, encoded)
      yield* Effect.sync(() => storage.sql.exec("DROP TRIGGER reject_join"))
      loseAck = true
      const lostAck = yield* settlement.finalizeResult(request, encoded)
      const exact = yield* settlement.reconcileResult(request, encoded)
      const other = new TextEncoder().encode("99")
      const differentValue = yield* settlement.reconcileResult(request, {
        ...encoded,
        payloadBytes: other
      })
      const differentProjection = yield* settlement.reconcileResult(request, {
        ...encoded,
        semanticProjectionBytes: other
      })
      const noResult = yield* settlement.store.reconcileFinalization(request)
      return {
        childId: ownership.jobId,
        afterRollback,
        rolledBack,
        retryable,
        lostAck,
        exact,
        differentValue,
        differentProjection,
        noResult
      }
    })
  }

  private drain(role: "parent" | "child") {
    const storage = this.ctx.storage
    const record = (phase: string, jobId: string, detail: unknown) =>
      Effect.sync(() => {
        storage.sql.exec(
          "INSERT INTO flowCalls (phase,jobId,detail) VALUES (?,?,?)",
          phase,
          jobId,
          JSON.stringify(detail)
        )
      })
    return Effect.gen(function* () {
      const handlers = yield* JobFlow.handlers(flow, parents, {
        fanOut: (input, plan) =>
          record("fanOut", input.context.jobId, input.payload).pipe(
            Effect.as([plan.group("render", renderItems)])
          ),
        children: {
          render: (input) =>
            record("render", input.context.jobId, input.payload).pipe(
              Effect.as(renderValue(input.payload))
            )
        },
        collect: (input, results) =>
          Effect.gen(function* () {
            const first = yield* results.page({ child: "render", limit: 1 })
            const second =
              first.next === undefined
                ? undefined
                : yield* results.page({ child: "render", limit: 1, cursor: first.next })
            yield* record("collect", input.context.jobId, {
              pages:
                second === undefined ? [first.entries] : [first.entries, second.entries],
              exhausted: (second ?? first).next === undefined
            })
          })
      })
      const worker = yield* makeFlowWorker(storage, budget, handlers, {
        queues: [
          { queue: parents },
          { queue: flow.children.render.queue, concurrency: 2 }
        ]
      })
      return yield* role === "parent"
        ? worker.drain(parents, { maxJobs: 1, recoveryLimit: 1 })
        : worker.drain(flow.children.render.queue, { maxJobs: 2, recoveryLimit: 2 })
    }).pipe(Effect.timeout("2 seconds"))
  }

  async fetch(request: Request) {
    const url = new URL(request.url)
    return Match.value(url.pathname).pipe(
      Match.when("/flow/state", () => Response.json(this.inspect())),
      Match.when("/flow/progress", () =>
        respond(
          Effect.gen({ self: this }, function* () {
            const id = yield* Schema.decodeUnknownEffect(JobId)(
              url.searchParams.get("id")
            )
            const runtime = yield* SqliteFlow.make(this.ctx.storage, {
              operationResponseBudget: Duration.millis(budget)
            })
            const definition =
              url.searchParams.get("join") === "allSucceeded" ? strictFlow : flow
            return Option.getOrNull(yield* runtime.inspect(definition, id))
          })
        )
      ),
      Match.when("/flow/abort", async () =>
        Response.json(await Effect.runPromise(this.enqueue("abort")))
      ),
      Match.when("/flow/enqueue", async () =>
        Response.json(await Effect.runPromise(this.enqueue("commit")))
      ),
      Match.when("/flow/enqueue-second", async () =>
        Response.json(await Effect.runPromise(this.enqueue("commit", "second-operation")))
      ),
      Match.when("/flow/conflict", async () =>
        Response.json(await Effect.runPromise(this.enqueue("conflict")))
      ),
      Match.when("/flow/strict", async () =>
        Response.json(await Effect.runPromise(this.enqueue("strict")))
      ),
      Match.when("/flow/publish", async () =>
        Response.json(await Effect.runPromise(this.publish(false)))
      ),
      Match.when("/flow/empty", async () =>
        Response.json(await Effect.runPromise(this.publish(true)))
      ),
      Match.when("/flow/publication-window", async () =>
        Response.json(await Effect.runPromise(this.publish(true, true)))
      ),
      Match.when("/flow/settlement-window", async () =>
        Response.json(await Effect.runPromise(this.settle("cleanup-with-loss")))
      ),
      Match.when("/flow/complete", async () =>
        Response.json(await Effect.runPromise(this.settle("complete")))
      ),
      Match.when("/flow/last-with-loss", async () =>
        Response.json(await Effect.runPromise(this.settle("last-with-loss")))
      ),
      Match.when("/flow/dead", async () =>
        Response.json(await Effect.runPromise(this.settle("dead")))
      ),
      Match.when("/flow/retry", async () =>
        Response.json(await Effect.runPromise(this.settle("retry")))
      ),
      Match.when("/flow/retry-policy-wins", async () =>
        Response.json(await Effect.runPromise(this.settle("retry", false)))
      ),
      Match.when("/flow/expire", async () =>
        Response.json(await Effect.runPromise(this.settle("expire")))
      ),
      Match.when("/flow/drain-parent", async () =>
        Response.json(await Effect.runPromise(this.drain("parent")))
      ),
      Match.when("/flow/drain-children", async () =>
        Response.json(await Effect.runPromise(this.drain("child")))
      ),
      Match.orElse(() => this.maintenance(url))
    )
  }

  private maintenance(url: URL) {
    const storage = this.ctx.storage
    const { sql } = storage
    return Match.value(url.pathname).pipe(
      Match.when("/flow/ready", () => respond(readyFlow(storage))),
      Match.when("/flow/flip-sealed-phase", () => {
        sql.exec(
          `UPDATE flowRoots SET phase=CASE phase WHEN 'Collect' THEN 'JoinFailed' ELSE 'Collect' END
          WHERE phase IN ('Collect','JoinFailed') AND parentJobId=?`,
          url.searchParams.get("id")
        )
        return Response.json(null)
      }),
      Match.when("/flow/disabled-constraint", () => {
        const foreignKeys = url.searchParams.get("guard") === "foreign-keys"
        sql.exec(
          foreignKeys ? "PRAGMA foreign_keys=OFF" : "PRAGMA ignore_check_constraints=ON"
        )
        return respond(readyFlow(storage))
      }),
      Match.when("/flow/drop-cleanup-index", () => {
        sql.exec("DROP INDEX flowCleanupDue")
        return Response.json(null)
      }),
      Match.when("/flow/wrong-cleanup-index", () => {
        sql.exec("CREATE INDEX flowCleanupDue ON jobs(jobId)")
        return Response.json(null)
      }),
      Match.when("/flow/try-drain", () => respond(this.drain("parent"))),
      Match.when("/flow/hold", () => {
        sql.exec("INSERT INTO flowHolds VALUES (?)", url.searchParams.get("jobId"))
        return Response.json(null)
      }),
      Match.when("/flow/unhold", () => {
        sql.exec("DELETE FROM flowHolds WHERE jobId=?", url.searchParams.get("jobId"))
        return Response.json(null)
      }),
      Match.when("/flow/age", () => {
        const rows = sql
          .exec(
            `UPDATE jobs SET completedAt=1, createdAt=1, updatedAt=1
          WHERE jobId=? AND state='Completed' RETURNING jobId`,
            url.searchParams.get("jobId")
          )
          .toArray()
        if (url.searchParams.get("expireProof") === "true") {
          sql.exec(
            "UPDATE flowRoots SET reconcileUntil=0 WHERE parentJobId=?",
            url.searchParams.get("jobId")
          )
        }
        return Response.json(rows.length)
      }),
      Match.when("/flow/cleanup", () =>
        respond(
          makeFlowCleanup(storage).cleanupFlows({
            roots: Number(url.searchParams.get("roots")),
            memberships: Number(url.searchParams.get("memberships"))
          })
        )
      ),
      Match.when("/flow/cleanup-children", () =>
        respond(
          makeFlowCleanup(storage).cleanupDetachedChildren(
            Number(url.searchParams.get("limit"))
          )
        )
      ),
      Match.orElse(() => new Response(null, { status: 404 }))
    )
  }
}
