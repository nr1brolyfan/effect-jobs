import { assert, expect, it } from "@effect/vitest"
import * as Array from "effect/Array"
import * as Boolean from "effect/Boolean"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Layer from "effect/Layer"
import * as Metric from "effect/Metric"
import * as Num from "effect/Number"
import * as Ref from "effect/Ref"
import * as Schema from "effect/Schema"
import * as TestClock from "effect/testing/TestClock"
import { Job, Jobs, Policy, Retry } from "../../src/index.ts"
import * as TestJobs from "../../src/TestJobs.ts"

const Work = Job.make("Work", { input: Schema.String, success: Schema.String })
const key = (value: string) => value

const options = { concurrency: { limit: 1, key } }
const handler = Work.handle(Effect.succeed, options)
const pass = () => Jobs.drain({ limit: 1 }).pipe(Effect.provide(Jobs.worker(handler)))

const layer = Jobs.client(Work).pipe(Layer.provideMerge(TestJobs.layer))

it.effect("shares overlapping pages without reserving work behind a blocked local slot", () =>
  Effect.gen(function* () {
    const store = yield* Jobs.Store
    const first = yield* Work.submit("a")
    const second = yield* Work.submit("b")
    const routing = yield* Deferred.make<void>()
    const routed = yield* Deferred.make<void>()
    const claiming = yield* Deferred.make<void>()
    const claimed = yield* Deferred.make<void>()
    const routes = yield* Ref.make(0)
    const claims = yield* Ref.make(0)

    const route: (typeof store)["route"] = (ticket, execution) =>
      Effect.gen(function* () {
        yield* Ref.update(routes, Num.increment)

        yield* Effect.andThen(Deferred.succeed(routing, undefined), Deferred.await(routed)).pipe(
          Effect.when(Effect.succeed(ticket.row.id === first.id))
        )

        return yield* store.route(ticket, execution)
      })

    const claim: (typeof store)["claim"] = (request) =>
      Effect.gen(function* () {
        yield* Ref.update(claims, Num.increment)

        yield* Effect.andThen(Deferred.succeed(claiming, undefined), Deferred.await(claimed)).pipe(
          Effect.when(Effect.succeed(request.ticket.row.id === first.id))
        )

        return yield* store.claim(request)
      })

    const shared = Jobs.Store.of({
      ...store,
      route,
      claim
    })

    const drain = (id: string) =>
      Jobs.drain({ limit: 2 }).pipe(
        Effect.provide(Jobs.worker(handler, { capacity: 1, id })),
        Effect.provideService(Jobs.Store, shared)
      )

    const blocked = yield* Effect.forkChild(drain("first"))
    yield* Deferred.await(routing)
    expect(yield* drain("second")).toMatchObject({ settled: 1 })
    expect(yield* second.await).toBe("b")
    yield* Deferred.succeed(routed, undefined)
    yield* Deferred.await(claiming)
    expect(yield* drain("third")).toMatchObject({ started: 0 })
    yield* Deferred.succeed(claimed, undefined)
    expect(yield* Fiber.join(blocked)).toMatchObject({ settled: 1 })
    expect(yield* first.await).toBe("a")
    expect(yield* Ref.get(routes)).toBe(2)
    expect(yield* Ref.get(claims)).toBe(2)

    const skips = Array.filter(
      yield* Metric.snapshot,
      (entry) => entry.id === "effect_jobs_local_skips_total"
    )

    expect(skips).toMatchObject([
      { attributes: { phase: "route" }, state: { count: 2 } },
      { attributes: { phase: "claim" }, state: { count: 1 } }
    ])
  }).pipe(Effect.provide(layer), Effect.provideService(Metric.MetricRegistry, new Map()))
)

it.effect("releases local attempts on interruption so another drain can take the same revision", () =>
  Effect.gen(function* () {
    const store = yield* Jobs.Store
    const run = yield* Work.submit("retry")
    const entered = yield* Deferred.make<void>()

    const claim: (typeof store)["claim"] = (request) =>
      Boolean.match(request.worker === "blocked", {
        onTrue: () => Effect.andThen(Deferred.succeed(entered, undefined), Effect.never),
        onFalse: () => store.claim(request)
      })

    const shared = Jobs.Store.of({
      ...store,
      claim
    })

    const drain = (id: string) =>
      Jobs.drain().pipe(
        Effect.provide(Jobs.worker(handler, { id })),
        Effect.provideService(Jobs.Store, shared)
      )

    const blocked = yield* Effect.forkChild(drain("blocked"))
    yield* Deferred.await(entered)
    yield* Fiber.interrupt(blocked)
    expect(yield* drain("peer")).toMatchObject({ settled: 1 })
    expect(yield* run.await).toBe("retry")
  }).pipe(Effect.provide(layer))
)

it.effect("allows a new revision while the prior settlement is still returning", () =>
  Effect.gen(function* () {
    const store = yield* Jobs.Store
    const run = yield* Work.submit("again")
    const committed = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()

    const settle: (typeof store)["settle"] = (claim, value) =>
      store
        .settle(claim, value)
        .pipe(
          Effect.tap(() =>
            Effect.andThen(Deferred.succeed(committed, undefined), Deferred.await(release)).pipe(
              Effect.when(Effect.succeed(claim.attempt === 1))
            )
          )
        )

    const shared = Jobs.Store.of({
      ...store,
      settle
    })

    const retry = Work.handle(
      (input) =>
        Effect.flatMap(Job.Current, ({ attempt }) =>
          Boolean.match(attempt === 1, {
            onTrue: () => Effect.fail(new Job.Transient({})),
            onFalse: () => Effect.succeed(input)
          })
        ),
      { retry: Retry.fixed({ attempts: 2, delay: 1 }) }
    )

    const drain = Jobs.drain({ limit: 1 }).pipe(
      Effect.provide(Jobs.worker(retry)),
      Effect.provideService(Jobs.Store, shared)
    )

    const first = yield* Effect.forkChild(drain)
    yield* Deferred.await(committed)
    yield* TestClock.adjust(1)
    expect(yield* drain).toMatchObject({ settled: 1 })
    yield* Deferred.succeed(release, undefined)
    expect(yield* Fiber.join(first)).toMatchObject({ settled: 1 })
    expect(yield* run.await).toBe("again")
  }).pipe(Effect.provide(layer))
)

it.effect("reaches an independent key on restart and keeps deadline and lease wakes while blocked", () =>
  Effect.gen(function* () {
    const store = yield* Jobs.Store
    const policy = yield* Policy.resolve("Work@1", options)
    const busy = yield* policy.forInput("busy")
    const holder = yield* Work.submit("busy")
    const expiring = yield* Work.submit("busy", { deadline: 100 })

    yield* Effect.forEach(Array.range(1, 100), () => Work.submit("busy"), {
      discard: true
    })

    const other = yield* Work.submit("free")

    yield* Effect.forEach(
      yield* store.pendingRoutes([Work], 103),
      (ticket) =>
        Boolean.match(ticket.row.id === other.id, {
          onTrue: () => policy.forInput("free"),
          onFalse: () => Effect.succeed(busy)
        }).pipe(Effect.flatMap((route) => store.route(ticket, route))),
      { discard: true }
    )

    const [ticket] = yield* store.candidates([Work], 1)
    assert.ok(ticket)
    yield* store.claim({ ticket, worker: "holder", lease: 300 })
    expect(yield* pass()).toMatchObject({ started: 1, nextWakeUp: 100 })
    expect(yield* other.await).toBe("free")
    yield* TestClock.adjust(100)
    expect(yield* pass()).toMatchObject({ started: 0, recovered: 1, nextWakeUp: 300 })
    expect((yield* expiring.status)._tag).toBe("Expired")
    yield* TestClock.adjust(200)
    expect(yield* pass()).toMatchObject({ started: 1, recovered: 1, nextWakeUp: 0 })
    expect((yield* holder.status).recoveries).toBe(1)
  }).pipe(Effect.provide(layer))
)
