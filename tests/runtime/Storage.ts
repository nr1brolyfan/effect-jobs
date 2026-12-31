import { inspect } from "node:util"
import { assert, expect, it } from "@effect/vitest"
import * as A from "effect/Array"
import * as Boolean from "effect/Boolean"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Layer from "effect/Layer"
import * as Match from "effect/Match"
import * as Metric from "effect/Metric"
import * as MutableRef from "effect/MutableRef"
import * as Num from "effect/Number"
import * as Option from "effect/Option"
import * as Predicate from "effect/Predicate"
import * as Ref from "effect/Ref"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import * as TestClock from "effect/testing/TestClock"
import * as Tracer from "effect/Tracer"
import * as Workflow from "effect/workflow/Workflow"
import * as WorkflowEngine from "effect/workflow/WorkflowEngine"
import * as Model from "../../src/core/Model.ts"
import { Job, Jobs, Policy, Trigger } from "../../src/index.ts"
import * as WorkflowJob from "../../src/WorkflowJob.ts"
import * as Administration from "../execution/Administration.ts"
import * as Validation from "./Validation.ts"

const Work = Job.make("Send", { input: Schema.Int, success: Schema.String, error: Schema.Literal("Failed") })
const Batch = Job.make("Batch", { input: Schema.Array(Schema.Int), success: Schema.Array(Schema.String) })
const All = Jobs.make("Storage").pipe(Jobs.add(Work), Jobs.add(Batch))
const services = Layer.merge(Jobs.client(All), Jobs.Admin.layer)
const echo = Work.handle((id) => Effect.succeed(`sent:${id}`))
const drain = Jobs.drain({ limit: 10 }).pipe(Effect.provide(Jobs.worker(echo)))

type Test<Failure> = <E>(
  space: string,
  test: Effect.Effect<void, E, Jobs.Client | Jobs.Admin | Jobs.Store>,
  cleanup?: Jobs.Cleanup
) => Effect.Effect<void, E | Failure>

export const suite = <Failure>(check: Test<Failure>) => {
  it.live("only permits verification on the outer owner and skips it after a known commit", () =>
    check(
      "verify",
      Effect.gen(function* () {
        const checks = yield* Ref.make(0)

        const inner = Work.submit(1).pipe(
          Jobs.transaction({ verify: (run) => Effect.andThen(Ref.update(checks, Num.increment), run.exists) })
        )

        const result = yield* Effect.gen(function* () {
          expect(yield* Effect.flip(inner)).toMatchObject({
            _tag: "TransactionRequired",
            reason: "outermost"
          })

          const submitted = yield* Jobs.transaction(Work.submit(2))
          expect(yield* Effect.flip(submitted.exists)).toMatchObject({ _tag: "TransactionRequired" })

          return { run: submitted }
        }).pipe(
          Jobs.transaction({
            verify: ({ run }) => Effect.andThen(Ref.update(checks, Num.increment), run.exists)
          })
        )

        expect(yield* result.run.exists).toBe(true)
        expect(yield* Batch.run(result.run.id).exists).toBe(false)
        expect(yield* Ref.get(checks)).toBe(0)
        expect(yield* Stream.runCollect((yield* Jobs.Admin).runs())).toHaveLength(1)
      })
    )
  )

  it.live("validates addresses, retry scope, trigger IDs and family commands before mutation", () =>
    check("validation", Validation.exercise)
  )

  it.live("pages narrow diagnostics by insertion order across paused queues and unsupported versions", () =>
    check(
      "diagnostics",
      Effect.gen(function* () {
        const admin = yield* Jobs.Admin
        const done = yield* Jobs.transaction(Work.submit(0))
        yield* drain
        yield* done.await
        yield* Jobs.transaction(Batch.submit([1]))
        yield* Jobs.transaction(Work.submit(2, { delay: "1 day" }))
        yield* admin.pause("default", { key: "pause", actor: "operator", reason: "maintenance" })
        const first = yield* admin.diagnostics({ supported: [Work], limit: 1 })

        expect(first).toMatchObject({
          inspected: 1,
          depth: 1,
          due: 1,
          pausedQueuesDepth: 1,
          unsupported: 1,
          missing: [{ name: "Batch", version: 1 }]
        })

        expect(first.next).toBeGreaterThan(0)
        assert.isNotNull(first.next)
        const second = yield* admin.diagnostics({ queue: "default", supported: All.jobs, after: first.next })
        expect(second).toMatchObject({ inspected: 1, next: null, depth: 1, due: 0, unsupported: 0 })
        expect((yield* admin.diagnostics({ queue: "another" })).inspected).toBe(0)
      })
    )
  )

  it.live("keeps raw SQL rows, application failures and operator data off tracer exits", () => {
    const recorded = MutableRef.make<ReadonlyArray<Tracer.NativeSpan>>([])

    const span: Tracer.Tracer["span"] = (options) => {
      const created = new Tracer.NativeSpan(options)
      MutableRef.update(recorded, A.append(created))

      return created
    }

    const tracer = Tracer.make({
      span
    })

    return check(
      "telemetry",
      Effect.gen(function* () {
        const admin = yield* Jobs.Admin
        const submit = Work.submit(11, { key: "PRIVATE_KEY", metadata: { secret: "PRIVATE_MESSAGE" } })
        const rollback = Jobs.transaction(Effect.andThen(submit, Effect.fail("PRIVATE_FAILURE")))
        expect(yield* Effect.flip(rollback)).toBe("PRIVATE_FAILURE")
        const run = yield* Jobs.transaction(submit)
        yield* drain
        expect(yield* run.await).toBe("sent:11")

        yield* admin.pause("default", {
          key: "PRIVATE_COMMAND",
          actor: "PRIVATE_USER",
          reason: "PRIVATE_REASON"
        })

        expect(yield* Stream.runCollect(admin.runs())).toHaveLength(1)
        expect(yield* Stream.runCollect(admin.history())).toHaveLength(1)

        const spans = MutableRef.get(recorded)

        expect(A.map(spans, (span) => span.name)).toEqual(
          expect.arrayContaining(["Jobs.submit", "Jobs.claim", "Jobs.execute"])
        )

        A.forEach(spans, (span) => {
          expect(span.name).toMatch(/^Jobs\./u)
          expect(span.status).toMatchObject({ _tag: "Ended", exit: Exit.void })
        })

        expect(inspect(spans, { depth: null })).not.toContain("PRIVATE_")
      }).pipe(Effect.withTracer(tracer), Effect.annotateSpans("tenant", "PRIVATE_TENANT"))
    )
  })

  it.live("serializes operator requests with application rollback and durable audit replay", () =>
    check("administration", Administration.exercise)
  )

  it.live("revisits protected families without starving other roots and rolls a failed cleanup back", () => {
    return Effect.gen(function* () {
      const mode = yield* Ref.make<"retain" | "release" | "fail">("retain")
      const observed = yield* Ref.make<ReadonlyArray<string>>([])
      const held = yield* Ref.make("")

      const cleanup: Jobs.Cleanup = Effect.fnUntraced(function* (candidate) {
        const { root, children, observedAt } = candidate
        expect(root.cleanupAt).toBeLessThanOrEqual(observedAt)
        yield* Ref.update(observed, A.append(root.id))
        const action = yield* Ref.get(mode)

        return yield* Boolean.match(root.id === (yield* Ref.get(held)), {
          onTrue: () => {
            expect(children).toHaveLength(2)

            return Effect.succeed(
              Boolean.match(action === "retain", {
                onTrue: () => "retain" as const,
                onFalse: () => "release" as const
              })
            )
          },
          onFalse: () =>
            Boolean.match(action === "fail", {
              onTrue: () =>
                Effect.fail(
                  new Jobs.StorageError({ operation: "write", outcome: "NotCommitted", reason: "Other" })
                ),
              onFalse: () => Effect.succeed("release" as const)
            })
        })
      })

      return yield* check(
        "cleanup",
        Effect.gen(function* () {
          const admin = yield* Jobs.Admin

          const plan = Batch.handle((inputs) => Effect.succeed(Job.children(Work, { inputs })), {
            retention: { success: 0 }
          })

          const part = Work.handle((value) => Effect.succeed(String(value)), { retention: { success: 0 } })
          const run = yield* Jobs.transaction(Batch.submit([1, 2]))
          yield* Ref.set(held, run.id)
          const second = yield* Jobs.transaction(Work.submit(3))

          const consume = Jobs.drain({ limit: 5 }).pipe(
            Effect.provide(Jobs.worker(plan, part, { capacity: 1 }))
          )

          yield* consume

          expect((yield* Effect.flip(admin.cleanup({ limit: 0 })))._tag).toBe("Invalid")
          expect((yield* Effect.flip(admin.cleanup({ limit: 501 })))._tag).toBe("Invalid")
          expect((yield* Effect.flip(admin.cleanup({ limit: 1, after: -1 })))._tag).toBe("Invalid")
          const page = yield* admin.cleanup({ limit: 1 })
          expect(page).toMatchObject({ removed: 0, retained: 1 })
          expect(page.next).toBeGreaterThan(0)
          expect(yield* Ref.get(observed)).toEqual([run.id])

          assert.isNotNull(page.next)

          expect(yield* admin.cleanup({ limit: 2, after: page.next })).toEqual({
            removed: 1,
            retained: 0,
            next: null
          })

          expect(yield* Ref.get(observed)).toEqual([run.id, second.id])
          expect(yield* run.await).toEqual(["1", "2"])
          const third = yield* Jobs.transaction(Work.submit(4))
          yield* consume

          yield* Ref.set(mode, "fail")
          expect((yield* Effect.flip(admin.cleanup({ limit: 2 })))._tag).toBe("StorageError")
          expect(yield* Stream.runCollect(run.children)).toHaveLength(2)
          expect(yield* third.await).toBe("4")
          yield* Ref.set(mode, "release")
          expect(yield* admin.cleanup({ limit: 5 })).toEqual({ removed: 2, retained: 0, next: null })
          expect(yield* Stream.runCollect(admin.runs())).toEqual([])
        }),
        cleanup
      )
    })
  })

  it.live(
    "persists the workflow signal with terminal settlement and holds cleanup across a failed delivery",
    () => {
      const idempotencyKey = (payload: { readonly id: number }) => String(payload.id)

      const workflow = Workflow.make("SendWorkflow", {
        payload: { id: Schema.Int },
        success: Schema.String,
        idempotencyKey
      })

      const registration = workflow
        .toLayer((payload) => WorkflowJob.execute("send", Work, payload.id).pipe(Effect.orDie))
        .pipe(Layer.provideMerge(WorkflowEngine.layerMemory))

      return check(
        "workflow",
        Effect.gen(function* () {
          const instance = yield* Effect.forkChild(workflow.execute({ id: 8 }))
          const admin = yield* Jobs.Admin
          const storage = yield* Jobs.Store
          const handler = Work.handle((id) => Effect.succeed(`sent:${id}`), { retention: { success: 0 } })
          const jobs = Jobs.drain().pipe(Effect.provide(Jobs.worker(handler)))

          yield* jobs.pipe(
            Effect.tap((report) => Effect.yieldNow.pipe(Effect.when(Effect.succeed(report.started === 0)))),
            Effect.repeat({ while: (report) => report.started === 0 })
          )

          const engine = yield* WorkflowEngine.WorkflowEngine
          const deferredDone = () => Effect.die("offline")

          const unavailable = { ...engine, deferredDone }

          const failed = yield* WorkflowJob.dispatch().pipe(
            Effect.provideService(WorkflowEngine.WorkflowEngine, unavailable)
          )

          expect(failed.failed).toBe(1)
          expect(yield* admin.diagnostics()).toMatchObject({ depth: 0, workflowDeliveries: 1 })
          expect((yield* admin.cleanup({ limit: 1 })).removed).toBe(0)
          expect(yield* storage.notifications(10)).toHaveLength(1)
          expect((yield* WorkflowJob.dispatch()).delivered).toBe(1)
          expect(yield* Fiber.join(instance)).toBe("sent:8")
          expect((yield* admin.diagnostics()).workflowDeliveries).toBe(0)
          expect(yield* storage.notifications(10)).toEqual([])
          expect((yield* admin.cleanup({ limit: 1 })).removed).toBe(1)
          expect(yield* workflow.execute({ id: 8 })).toBe("sent:8")
        }).pipe(Effect.provide(registration))
      )
    }
  )

  it.live("rejects a captured jobs frame after the body closes but before the driver commits", () =>
    check(
      "closed-frame",
      Effect.gen(function* () {
        const client = yield* Jobs.Client

        // The prepare observer runs with the driver transaction still active.
        yield* client.storage.transaction(Effect.context<Jobs.Client>(), (captured) =>
          Effect.gen(function* () {
            const late = Jobs.transaction(Effect.void).pipe(Effect.provideContext(captured))
            const exit = yield* Effect.exit(late)
            assert.ok(Exit.isFailure(exit))

            expect(exit.cause.reasons).toMatchObject([
              { _tag: "Fail", error: { _tag: "TransactionRequired", reason: "ended" } }
            ])
          })
        )
      })
    )
  )

  it.live("interrupts a scoped savepoint before closing the outer transaction", () =>
    check(
      "scoped-savepoint",
      Effect.gen(function* () {
        const entered = yield* Deferred.make<void>()

        const nested = Jobs.transaction(
          Effect.gen(function* () {
            yield* Work.submit(2)
            yield* Deferred.succeed(entered, undefined)

            return yield* Effect.never
          })
        )

        const body = Effect.gen(function* () {
          yield* Work.submit(1)
          const child = yield* Effect.forkScoped(nested)

          return yield* Fiber.join(child)
        })

        const parent = yield* Effect.forkChild(Jobs.transaction(Effect.scoped(body)))
        yield* Deferred.await(entered)
        yield* Fiber.interrupt(parent)
        expect(Exit.hasInterrupts(yield* Fiber.await(parent))).toBe(true)
        expect(yield* Stream.runCollect((yield* Jobs.Admin).runs())).toEqual([])
      })
    )
  )

  it.live("refuses a concurrent savepoint rollback and closes inherited transaction contexts", () =>
    check(
      "isolation",
      Effect.gen(function* () {
        const entered = yield* Deferred.make<void>()
        const end = yield* Deferred.make<void>()

        const overlap = Jobs.transaction(
          Effect.gen(function* () {
            yield* Work.submit(1)

            const failing = yield* Effect.forkChild(
              Effect.ignore(
                Jobs.transaction(
                  Effect.gen(function* () {
                    yield* Work.submit(2)
                    yield* Deferred.succeed(entered, undefined)
                    yield* Deferred.await(end)

                    return yield* Effect.fail("rollback savepoint")
                  })
                )
              )
            )

            yield* Deferred.await(entered)
            const sibling = yield* Effect.forkChild(Effect.ignore(Work.submit(3)))
            yield* Effect.yieldNow
            yield* Deferred.succeed(end, undefined)
            yield* Fiber.join(failing)
            yield* Fiber.join(sibling)
          })
        )

        expect(yield* Effect.flip(overlap)).toMatchObject({ reason: "rollback-only" })
        const admin = yield* Jobs.Admin
        expect(yield* Stream.runCollect(admin.runs())).toEqual([])

        const captured = yield* Jobs.transaction(
          Effect.gen(function* () {
            yield* Effect.all([Work.submit(1), Work.submit(3)], { concurrency: 2 })
            yield* Effect.ignore(Jobs.transaction(Effect.andThen(Work.submit(2), Effect.fail("optional"))))

            return yield* Effect.context<Jobs.Client>()
          })
        )

        const stale = yield* Effect.flip(Effect.provideContext(Work.submit(4), captured))
        expect(stale).toMatchObject({ _tag: "TransactionRequired", reason: "ended" })
        expect(yield* Stream.runCollect(admin.runs())).toHaveLength(2)
        expect((yield* drain).started).toBe(2)
      })
    )
  )

  it.live("retains one identity for simultaneous submissions, protects content, and bounds enumeration", () =>
    check(
      "keys",
      Effect.gen(function* () {
        const same = Jobs.transaction(Work.submit(1, { key: "account" }))

        const handles = yield* Effect.all(
          Array.from({ length: 10 }, () => same),
          { concurrency: 5 }
        )

        expect(new Set(A.map(handles, (run) => run.id)).size).toBe(1)
        expect(A.filter(handles, (run) => run.submission === "Inserted")).toHaveLength(1)
        expect(A.filter(handles, (run) => run.submission === "Existing")).toHaveLength(9)

        expect((yield* Effect.flip(Jobs.transaction(Work.submit(2, { key: "account" }))))._tag).toBe(
          "Conflict"
        )

        yield* Jobs.transaction(
          Effect.forEach(
            Array.from({ length: 102 }, (_, i) => i),
            (id) => Work.submit(id, { delay: "3 days" }),
            { discard: true }
          )
        )

        const admin = yield* Jobs.Admin
        const page = yield* Stream.runCollect(admin.runs({ job: Work, status: "Scheduled" }))
        expect(new Set(A.map(page, (row) => row.id)).size).toBe(102)
        expect((yield* drain).started).toBe(1)
        assert.isDefined(handles[0])
        expect(yield* handles[0].await).toBe("sent:1")
        expect(yield* Work.run(handles[0].id).exists).toBe(true)
      })
    )
  )

  it.live("skips a saturated shared policy before limiting a fresh worker's scan", () =>
    check(
      "contention",
      Effect.gen(function* () {
        const storage = yield* Jobs.Store

        const key = (id: number) => Boolean.match(id < 102, { onTrue: () => "busy", onFalse: () => "free" })

        const options = {
          concurrency: 2,
          policy: Policy.make<number>("tenant", {
            concurrency: {
              limit: 1,
              key
            }
          })
        }

        const handler = Work.handle((id) => Effect.succeed(String(id)), options)
        const policy = yield* Policy.resolve("Send@1", options)

        const submitted = yield* Jobs.transaction(
          Effect.forEach(
            Array.from({ length: 103 }, (_, id) => id),
            (id) => Work.submit(id)
          )
        )

        const pending = yield* storage.pendingRoutes([Work], 103)

        yield* Effect.forEach(
          pending,
          Effect.fnUntraced(function* (ticket, id) {
            yield* storage.route(ticket, yield* policy.forInput(id))
          }),
          { discard: true }
        )

        const [ticket] = yield* storage.candidates([Work], 1)
        assert.isDefined(ticket)
        const holder = yield* storage.claim({ ticket, worker: "holder", lease: 60_000 })
        assert.isDefined(submitted[0])
        const lease = (yield* submitted[0].status).leaseUntil
        expect(lease).not.toBeNull()

        const pass = () => Jobs.drain({ limit: 1 }).pipe(Effect.provide(Jobs.worker(handler)))
        expect(yield* pass()).toMatchObject({ started: 1, nextWakeUp: lease })
        assert.isDefined(submitted[102])
        expect((yield* submitted[102].status)._tag).toBe("Succeeded")
        expect(yield* pass()).toMatchObject({ started: 0, nextWakeUp: lease })
        assert.isDefined(holder)
        yield* storage.settle(holder, Model.Settlement.Success({ result: '"0"' }))
        expect((yield* pass()).started).toBe(1)
        assert.isDefined(submitted[1])
        expect((yield* submitted[1].status)._tag).toBe("Succeeded")
      })
    )
  )

  it.live("allows late renewal and settlement until recovery wins, without shortening a lease", () =>
    check(
      "late-owner",
      Effect.gen(function* () {
        const store = yield* Jobs.Store
        yield* TestClock.setTime(1_000)
        const handle = yield* Jobs.transaction(Work.submit(1, { delay: 50 }))
        expect(yield* handle.status).toMatchObject({ createdAt: 1_000, availableAt: 1_050 })
        expect(yield* drain).toMatchObject({ started: 0, observedAt: 1_000, nextWakeUp: 1_050 })
        yield* TestClock.adjust(50)
        const [ticket] = yield* store.candidates([Work], 1)
        assert.isDefined(ticket)
        const claim = yield* store.claim({ ticket, worker: "one", lease: 100 })
        assert.isDefined(claim)
        yield* TestClock.adjust(101)
        expect(yield* store.check(claim)).toBe("Running")
        yield* store.progress(claim, { completed: 1, total: 2 })
        expect(yield* store.renew(claim, 100)).toBe("Running")
        expect(yield* handle.status).toMatchObject({ leaseUntil: 1_251, progress: { completed: 1 } })
        yield* TestClock.setTime(1_100)
        yield* store.renew(claim, 100)
        expect((yield* handle.status).leaseUntil).toBe(1_251)
        yield* TestClock.setTime(1_250)
        expect(yield* store.recover([Work], 1)).toBe(0)
        yield* TestClock.adjust(1)
        const success = Model.Settlement.Success({ result: '"done"' })

        expect((yield* Effect.flip(store.settle({ ...claim, parentId: claim.id }, success)))._tag).toBe(
          "LeaseLost"
        )

        expect(yield* store.settle(claim, success)).toMatchObject({
          _tag: "Succeeded",
          updatedAt: 1_251,
          recoveries: 0,
          attempt: 1
        })

        expect(yield* store.recover([Work], 1)).toBe(0)
        expect(yield* handle.await).toBe("done")
        yield* TestClock.adjust("24 hours")
        expect(yield* (yield* Jobs.Admin).cleanup({ limit: 1 })).toMatchObject({ removed: 1 })
      }).pipe(Effect.provide(TestClock.layer()))
    )
  )

  it.live("honors cancellation and deadline before late outcomes and dates retries at settlement", () =>
    check(
      "late-outcomes",
      Effect.gen(function* () {
        const store = yield* Jobs.Store
        const policy = yield* Policy.resolve("Send@1", {})
        const execution = yield* policy.forInput(1)
        const expired = yield* Jobs.transaction(Work.submit(1, { deadline: 150 }))
        const cancelled = yield* Jobs.transaction(Work.submit(1, { deadline: 150 }))
        const retrying = yield* Jobs.transaction(Work.submit(1))
        const pending = yield* store.pendingRoutes([Work], 3)
        yield* Effect.forEach(pending, (row) => store.route(row, execution))

        const [a, b, c] = yield* Effect.forEach(yield* store.candidates([Work], 3), (ticket) =>
          store.claim({ ticket, worker: "one", lease: 100 })
        )

        assert.isDefined(a)
        assert.isDefined(b)
        assert.isDefined(c)
        yield* TestClock.adjust(101)
        yield* cancelled.cancel
        yield* TestClock.adjust(49)
        expect(yield* store.renew(a, 100)).toBe("Expired")
        expect((yield* Effect.flip(store.progress(a, { completed: 1, total: 1 })))._tag).toBe("LeaseLost")
        const success = Model.Settlement.Success({ result: '"late"' })
        yield* store.settle(a, success)
        yield* store.settle(b, success)
        yield* store.settle(c, Model.Settlement.Retry({ reason: "Transient", delay: 50 }))
        expect((yield* expired.status)._tag).toBe("Expired")
        expect((yield* cancelled.status)._tag).toBe("Cancelled")
        expect(yield* retrying.status).toMatchObject({ _tag: "Retrying", availableAt: 200, retries: 1 })
        yield* TestClock.adjust(49)
        expect(yield* drain).toMatchObject({ started: 0, nextWakeUp: 200 })
        yield* TestClock.adjust(1)
        expect(yield* drain).toMatchObject({ started: 1, recovered: 0 })
      }).pipe(Effect.provide(TestClock.layer()))
    )
  )

  it.live.each(["fixed-window", "token-bucket"] as const)(
    "does not spend %s capacity twice across a clock rollback",
    (algorithm) =>
      check(
        algorithm,
        Effect.gen(function* () {
          const handler = Work.handle((id) => Effect.succeed(String(id)), {
            rateLimit: { algorithm, limit: 2, per: 1000 }
          })

          const once = Jobs.drain({ limit: 1 }).pipe(Effect.provide(Jobs.worker(handler, { capacity: 1 })))
          yield* Jobs.transaction(Effect.forEach([1, 2, 3], (id) => Work.submit(id)))
          yield* TestClock.setTime(1_000)
          expect((yield* once).started).toBe(1)
          yield* TestClock.setTime(0)
          expect((yield* once).started).toBe(1)
          yield* TestClock.setTime(1_000)
          expect((yield* once).started).toBe(0)
          yield* TestClock.setTime(2_000)
          expect((yield* once).started).toBe(1)

          expect(yield* Metric.snapshot).toContainEqual(
            expect.objectContaining({
              id: "effect_jobs_rate_clock_regressions_total",
              state: { count: 1, incremental: true }
            })
          )
        }).pipe(Effect.provide(TestClock.layer()), Effect.provideService(Metric.MetricRegistry, new Map()))
      )
  )

  it.live("charges a single permit across workers and fences stale owners after an abandoned claim", () =>
    check(
      "fencing",
      Effect.gen(function* () {
        const storage = yield* Jobs.Store
        const first = yield* Jobs.transaction(Work.submit(1))
        yield* Jobs.transaction(Work.submit(2))
        const policy = yield* Policy.resolve("Send@1", { concurrency: 1, recoveryAttempts: 1 })
        const execution = yield* policy.forInput(1)
        const pending = yield* storage.pendingRoutes([Work], 10)
        yield* Effect.forEach(pending, (row) => storage.route(row, execution))
        const [a, b] = yield* storage.candidates([Work], 2)
        assert.isDefined(a)
        assert.isDefined(b)
        const stale = yield* storage.claim({ ticket: a, worker: "one", lease: 350 })
        assert.isDefined(stale)
        expect(stale.id).toBe(first.id)
        expect(yield* storage.claim({ ticket: b, worker: "two", lease: 5000 })).toBeUndefined()
        yield* TestClock.adjust(349)
        expect(yield* storage.recover([Work], 1)).toBe(0)
        yield* TestClock.adjust(1)
        expect(yield* (yield* Jobs.Admin).diagnostics()).toMatchObject({ leased: 1, expiredLeases: 1 })
        const success = Model.Settlement.Success({ result: '"stale"' })
        expect(yield* storage.recover([Work], 1)).toBe(1)
        expect((yield* Effect.flip(storage.settle(stale, success)))._tag).toBe("LeaseLost")
        expect((yield* drain).started).toBe(2)
        expect((yield* Effect.flip(storage.renew(stale, 10_000)))._tag).toBe("LeaseLost")
        expect(yield* first.await).toBe("sent:1")
        expect(yield* first.status).toMatchObject({ attempt: 2, recoveries: 1 })

        expect(yield* Stream.runCollect(first.events)).toMatchObject([
          { cursor: 1, action: "Submitted", attempt: 0 },
          { cursor: 2, action: "Claimed", attempt: 1 },
          { cursor: 3, action: "Recovered", attempt: 1 },
          { cursor: 4, action: "Claimed", attempt: 2 },
          { cursor: 5, action: "Settled", attempt: 2 }
        ])
      }).pipe(Effect.provide(TestClock.layer()))
    )
  )

  it.live("keeps FIFO across routing races, paused contracts and deliberate worker subsets", () =>
    check(
      "routing",
      Effect.gen(function* () {
        const store = yield* Jobs.Store

        const key = (value: number | ReadonlyArray<number>) =>
          String(
            Match.value(value).pipe(
              Match.when(Match.number, (n) => n),
              Match.orElse((values) => values[0])
            )
          )

        const policy = Policy.make<number | ReadonlyArray<number>>("shared", {
          concurrency: {
            limit: 1,
            key
          },
          ordering: "fifo"
        })

        const head = yield* Jobs.transaction(Batch.submit([1]))
        const follower = yield* Jobs.transaction(Work.submit(1, { priority: 10 }))
        const independent = yield* Jobs.transaction(Work.submit(2))
        const [first, second, third] = yield* store.pendingRoutes(All.jobs, 3)
        assert.isDefined(first)
        assert.isDefined(second)
        assert.isDefined(third)
        const work = yield* Policy.resolve("Send@1", { policy })
        const batch = yield* Policy.resolve("Batch@1", { policy })
        yield* head.pause
        yield* store.route(second, yield* work.forInput(1))
        yield* store.route(third, yield* work.forInput(2))
        expect(yield* store.candidates(All.jobs, 1)).toEqual([])
        expect(yield* store.claim({ ticket: second, worker: "early", lease: 5000 })).toBeUndefined()
        // A worker without Batch cannot infer its policy before routing.
        const [stale] = yield* store.candidates([Work], 1)
        assert.isDefined(stale)
        expect(stale.row.id).toBe(follower.id)
        yield* store.route(first, yield* batch.forInput([1]))
        expect(yield* head.status).toMatchObject({ _tag: "Paused" })
        expect(yield* store.claim({ ticket: stale, worker: "late", lease: 5000 })).toBeUndefined()
        // Once routed, the shared key applies even to the smaller installation.
        expect((yield* store.candidates(All.jobs, 1))[0]?.row.id).toBe(independent.id)
        expect(yield* drain).toMatchObject({ started: 1, nextWakeUp: null })
        expect((yield* independent.status)._tag).toBe("Succeeded")
        expect((yield* follower.status)._tag).toBe("Queued")
        expect((yield* store.nextWakeUp(All.jobs)).nextWakeUp).toBeNull()
        yield* head.cancel
        expect((yield* drain).started).toBe(1)
        yield* Jobs.transaction(Batch.submit([3]))
        const subset = yield* Jobs.transaction(Work.submit(3))
        const handler = Work.handle((id) => Effect.succeed(String(id)), { policy })
        expect((yield* Jobs.drain().pipe(Effect.provide(Jobs.worker(handler)))).started).toBe(1)
        expect((yield* subset.status)._tag).toBe("Succeeded")
      })
    )
  )

  it.live("wakes the FIFO members needed to join a serial occurrence ahead of its successor", () =>
    check(
      "serial-family",
      Effect.gen(function* () {
        const store = yield* Jobs.Store
        const policy = Policy.make("shared", { concurrency: 1, ordering: "fifo" })
        const parent = Batch.handle((inputs) => Effect.succeed(Job.children(Work, { inputs })), { policy })
        const child = Work.handle((id) => Effect.succeed(String(id)), { policy })

        yield* Trigger.upsert({
          id: "serial-family",
          job: Batch,
          input: [1],
          every: 100,
          startsAt: 0,
          missed: "catch-up",
          overlap: "queue",
          limit: 2
        })

        expect(yield* store.tick([Batch], 2)).toBe(2)
        const middle = yield* Jobs.transaction(Work.submit(2))
        const once = Jobs.drain({ limit: 1 }).pipe(Effect.provide(Jobs.worker(parent, child)))
        expect((yield* once).started).toBe(1)
        const report = yield* once
        expect(report.started).toBe(1)
        const [part] = yield* store.candidates([Work], 1)
        assert.isDefined(part)
        expect(report.nextWakeUp).toBe(part.row.availableAt)
        expect((yield* middle.status)._tag).toBe("Succeeded")
        expect(yield* store.candidates([Batch], 1)).toEqual([])
        expect((yield* store.nextWakeUp([Batch])).nextWakeUp).toBeNull()
        expect((yield* once).started).toBe(1)
        expect(yield* store.candidates([Batch], 1)).toHaveLength(1)

        expect(yield* Jobs.drain().pipe(Effect.provide(Jobs.worker(parent, child)))).toMatchObject({
          started: 2,
          nextWakeUp: null
        })
      })
    )
  )

  it.live("joins two serial families whose children need each other's FIFO keys", () =>
    check(
      "crossed",
      Effect.gen(function* () {
        const key = (value: number | ReadonlyArray<number>) =>
          String(
            Match.value(value).pipe(
              Match.when(Match.number, (n) => n),
              Match.orElse((values) => values[0])
            )
          )

        const policy = Policy.make<number | ReadonlyArray<number>>("shared", {
          concurrency: {
            limit: 1,
            key
          },
          ordering: "fifo"
        })

        yield* Effect.forEach(
          [1, 2],
          Effect.fnUntraced(function* (id) {
            yield* Trigger.upsert({
              id: `cross-${id}`,
              job: Batch,
              input: [id],
              startsAt: 0,
              every: 10,
              missed: "catch-up",
              overlap: "queue",
              limit: 2
            })
          }),
          { discard: true }
        )

        const parent = Batch.handle(
          ([key]) =>
            Effect.succeed(
              Job.children(Work, {
                inputs: [Boolean.match(key === 1, { onTrue: () => 2, onFalse: () => 1 })]
              })
            ),
          { policy }
        )

        const child = Work.handle((id) => Effect.succeed(String(id)), { policy })
        const execute = Jobs.drain({ limit: 10 }).pipe(Effect.provide(Jobs.worker(parent, child)))
        expect((yield* execute).started).toBe(8)
        const admin = yield* Jobs.Admin
        expect(yield* Stream.runCollect(admin.runs({ status: "Succeeded" }))).toHaveLength(8)
      })
    )
  )

  it.live("fences stale occurrence and child tickets between replacement pages", () =>
    check(
      "replacement",
      Effect.gen(function* () {
        const store = yield* Jobs.Store

        const base = {
          id: "replace",
          job: Batch,
          input: [1],
          every: 100,
          startsAt: 0,
          missed: "catch-up"
        } as const

        yield* Trigger.upsert({ ...base, overlap: "allow", limit: 5 })
        expect(yield* store.tick([Batch], 5)).toBe(5)
        const parents = yield* store.pendingRoutes([Batch], 5)
        const plan = Batch.handle((inputs) => Effect.succeed(Job.children(Work, { inputs })))

        yield* Effect.forEach(
          A.take(parents, 4),
          Effect.fnUntraced(function* (ticket) {
            yield* Batch.run(ticket.row.id).reschedule({ delay: "1 day" })
          }),
          { discard: true }
        )

        expect((yield* Jobs.drain({ limit: 1 }).pipe(Effect.provide(Jobs.worker(plan)))).started).toBe(1)
        const fourth = parents[3]
        assert.isDefined(fourth)
        yield* Batch.run(fourth.row.id).reschedule({ delay: 0 })
        const [pending] = yield* store.pendingRoutes([Work], 1)
        assert.isDefined(pending)
        const execution = yield* (yield* Policy.resolve("Send@1", {})).forInput(1)
        const detached = { ...pending, row: { ...pending.row, parentId: null, position: null } }
        yield* store.route(detached, execution)
        expect(yield* store.pendingRoutes([Work], 1)).toHaveLength(1)
        yield* store.route(pending, execution)
        const [child] = yield* store.candidates([Work], 1)
        const [root] = yield* store.candidates([Batch], 1)
        assert.isDefined(child)
        assert.isDefined(root)
        const ticket = { ...child, row: { ...child.row, parentId: null, position: null } }
        expect(yield* store.claim({ ticket, worker: "detached", lease: 5000 })).toBeUndefined()
        yield* Trigger.upsert({ ...base, overlap: "replace", limit: 6 })
        expect(yield* store.tick([Batch], 1)).toBe(0)
        expect(yield* store.candidates(All.jobs, 1)).toEqual([])
        expect((yield* store.nextWakeUp([Work])).nextWakeUp).toBeNull()

        yield* Effect.forEach(
          [root, child],
          Effect.fnUntraced(function* (ticket) {
            expect(yield* store.claim({ ticket, worker: "late", lease: 5000 })).toBeUndefined()
          }),
          { discard: true }
        )

        expect(yield* store.tick([Batch], 1)).toBe(0)
        expect(yield* store.tick([Batch], 1)).toBe(1)
        expect((yield* store.read(child.row.id)).state).toBe("Cancelled")
        expect((yield* store.read(root.row.id)).state).toBe("Cancelled")
        expect((yield* Jobs.drain().pipe(Effect.provide(Jobs.worker(plan, echo)))).started).toBe(2)
      })
    )
  )

  it.live("installs schedules atomically and counts retained occurrences after removal", () =>
    check(
      "reinstall",
      Effect.gen(function* () {
        const base = { job: Work, input: 1, every: 1, startsAt: 0, limit: 1 }
        const once = Trigger.make("once", base)
        const invalid = Trigger.make("second", { job: Work, input: 1, cron: "not cron" })
        const install = Layer.build(Jobs.worker(echo, once, invalid))
        expect((yield* Effect.flip(Effect.scoped(install)))._tag).toBe("Invalid")
        const control = Trigger.get("once")
        expect((yield* Effect.flip(control.nextRun))._tag).toBe("NotFound")

        const tick = Jobs.drain().pipe(Effect.provide(Jobs.worker(echo, once)))
        expect((yield* tick).triggered).toBe(1)
        yield* control.remove
        yield* TestClock.adjust(5)
        expect((yield* tick).triggered).toBe(0)
        expect(yield* control.nextRun).toBeNull()
      }).pipe(Effect.provide(TestClock.layer()))
    )
  )

  it.live("leaves a serial trigger dormant until its paused head is released", () =>
    check(
      "serial",
      Effect.gen(function* () {
        const admin = yield* Jobs.Admin
        const store = yield* Jobs.Store

        yield* Trigger.upsert({
          id: "serial",
          job: Work,
          input: 1,
          every: 100,
          startsAt: 0,
          limit: 2,
          missed: "catch-up",
          overlap: "queue"
        })

        expect(yield* store.tick([Work], 2)).toBe(2)
        const [first, second] = yield* Stream.runCollect(admin.runs())
        assert.isDefined(first)
        assert.isDefined(second)
        const head = Work.run(first.id)
        yield* head.pause
        expect(yield* drain).toMatchObject({ started: 0, nextWakeUp: null })
        yield* head.cancel
        expect((yield* drain).started).toBe(1)
        expect(yield* Work.run(second.id).await).toBe("sent:1")
      })
    )
  )

  it.live(
    "uses a single cursor for concurrent trigger ticks and persists routing, pause and rate windows",
    () =>
      check(
        "recurring",
        Effect.gen(function* () {
          const admin = yield* Jobs.Admin
          yield* admin.pause("mail", { key: "hold", actor: "on-call", reason: "maintenance" })

          const scheduled = Trigger.make("daily", {
            job: Work,
            input: 1,
            every: "1 day",
            startsAt: 0,
            limit: 1
          })

          const handler = Work.handle((n) => Effect.succeed(String(n)), {
            queue: "mail",
            rateLimit: { limit: 1, per: "1 day", algorithm: "token-bucket" }
          })

          const tick = Jobs.drain().pipe(Effect.provide(Jobs.worker(handler, scheduled)))
          const reports = yield* Effect.all([tick, tick, tick], { concurrency: 3 })
          expect(A.reduce(reports, 0, (count, row) => count + row.triggered)).toBe(1)
          expect(A.every(reports, (row) => row.started === 0)).toBe(true)
          expect(yield* Trigger.get("daily").nextRun).toBeNull()
          const second = yield* Jobs.transaction(Work.submit(2))
          yield* admin.resume("mail", { key: "release", actor: "on-call", reason: "restored" })
          expect((yield* tick).started).toBe(1)
          // Both claims race for the same token. Without FIFO the order in which
          // they reach the meter lock is independent of candidate selection.
          const rows = yield* Stream.runCollect(admin.runs({ queue: "mail" }))
          expect(rows).toHaveLength(2)
          expect(rows[1]?.id).toBe(second.id)
          expect(A.filter(rows, Predicate.isTagged("Succeeded"))).toHaveLength(1)
          const blocked = Option.getOrUndefined(A.findFirst(rows, (row) => row.attempt === 0))
          assert.isDefined(blocked)
          expect(blocked.availableAt).toBeGreaterThan(blocked.createdAt)
          expect((yield* drain).started).toBe(0)
          expect(yield* admin.inspect(blocked.id)).toEqual(blocked)
        })
      )
  )

  it.live("durably joins, replays a subset after failure and cleans whole terminal families", () =>
    check(
      "family",
      Effect.gen(function* () {
        const shared = Policy.make("tenant", { concurrency: 1 })

        const plan = Batch.handle(
          (inputs) => Effect.succeed(Job.children(Work, { inputs, concurrency: 2 })),
          {
            policy: shared,
            retention: { success: 0, failure: 0 }
          }
        )

        const handler = Work.handle(
          (n) =>
            Boolean.match(n === 2, {
              onTrue: () => Effect.fail("Failed" as const),
              onFalse: () => Effect.succeed(String(n))
            }),
          { policy: shared, retention: { success: 0, failure: 0 } }
        )

        const batch = yield* Jobs.transaction(Batch.submit([1, 2, 3]))
        const admin = yield* Jobs.Admin
        yield* Jobs.drain().pipe(Effect.provide(Jobs.worker(plan)))
        expect((yield* batch.status)._tag).toBe("WaitingForChildren")
        expect((yield* admin.cleanup({ limit: 1 })).removed).toBe(0)
        const perform = Jobs.drain().pipe(Effect.provide(Jobs.worker(handler)))
        yield* perform
        expect((yield* batch.status)._tag).toBe("Failed")
        const replacement = yield* batch.retry({ children: "failed" })
        expect((yield* admin.cleanup({ limit: 1 })).removed).toBe(1)
        expect(yield* Stream.runCollect(admin.runs())).toHaveLength(4)
        const fixed = Work.handle((n) => Effect.succeed(`sent:${n}`), { retention: { success: 0 } })
        expect((yield* Jobs.drain().pipe(Effect.provide(Jobs.worker(fixed)))).started).toBe(1)
        expect(yield* replacement.await).toEqual(["1", "sent:2", "3"])

        expect(
          A.filter(yield* Stream.runCollect(replacement.events), (event) => event.action === "Joined")
        ).toHaveLength(1)

        expect((yield* admin.cleanup({ limit: 1 })).removed).toBe(1)
        expect(yield* Stream.runCollect(admin.runs())).toEqual([])
      })
    )
  )
}

export const provide = (storage: Layer.Layer<Jobs.Store, Jobs.Invalid>) =>
  services.pipe(Layer.provideMerge(storage))
