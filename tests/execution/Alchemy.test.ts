import { expect, it } from "@effect/vitest"
import {
  Callbacks,
  nextCallbackRun,
  resolveCallbackSchedule,
  type Callback,
  type CallbackFactory,
  type CallbackRecurrence,
  type CallbackStatus
} from "alchemy/Callback"
import { RuntimeContext } from "alchemy/RuntimeContext"
import * as Boolean from "effect/Boolean"
import * as Clock from "effect/Clock"
import * as Context from "effect/Context"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Layer from "effect/Layer"
import * as Match from "effect/Match"
import * as MutableRef from "effect/MutableRef"
import * as Schema from "effect/Schema"
import * as SchemaGetter from "effect/SchemaGetter"
import type * as Scope from "effect/Scope"
import * as TestClock from "effect/testing/TestClock"
import { coordinator } from "../../src/Alchemy.ts"
import { Job, Jobs } from "../../src/index.ts"
import * as TestJobs from "../../src/TestJobs.ts"

const Work = Job.make("Work", { input: Schema.String, success: Schema.String })

const services = Layer.merge(Jobs.client(Work), Jobs.worker(Work.handle(Effect.succeed))).pipe(
  Layer.provide(TestJobs.layer),
  Layer.merge(RuntimeContext.phantom)
)

// Model beta.88's distinction between the requested time exposed by getStatus
// and the actual delivery time after a failed attempt or inherited backoff.
const currentPass = Context.Reference<
  { active: boolean; row: { callback: string; progress: number } } | undefined
>("alchemy/Cloudflare/CurrentAlarmPass", { defaultValue: () => undefined })

interface Alarm extends CallbackStatus {
  readonly name: string
  readonly runAt: number
  readonly recurrence: CallbackRecurrence | undefined
  readonly run: Effect.Effect<unknown>
}

const scheduler = () => {
  const pending = new Map<string, Alarm>()

  const make: CallbackFactory = <Payload, R>(
    name: string,
    handler: (payload: Payload) => Effect.Effect<unknown, never, R>
  ) =>
    Effect.gen(function* (): Effect.fn.Return<Callback<Payload>, never, Exclude<R, Scope.Scope>> {
      const context = yield* Effect.context<Exclude<R, Scope.Scope>>()

      const schedule: Callback<Payload>["schedule"] = (id, options) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis
          const { at, recurrence } = yield* resolveCallbackSchedule(name, options, now)
          const pass = yield* currentPass
          const inherited = pass && (options.progress ?? -1) <= pass.row.progress

          const run = Effect.scoped(handler(options.payload)).pipe(Effect.provide(context))

          pending.set(id, {
            name,
            scheduledAt: at,
            runAt: Boolean.match(!!inherited, {
              onTrue: () => Math.max(at, now + 2_000),
              onFalse: () => at
            }),
            recurrence,
            progress: options.progress,
            run
          })
        })

      const getStatus: Callback<Payload>["getStatus"] = (id) =>
        Effect.sync(() => {
          const alarm = pending.get(id)

          return alarm && { scheduledAt: alarm.scheduledAt, progress: alarm.progress }
        })

      const cancel: Callback<Payload>["cancel"] = (id) => Effect.sync(() => void pending.delete(id))

      return {
        schedule,
        getStatus,
        cancel
      }
    })

  const fire = Effect.fnUntraced(function* (id: string = "drain") {
    const alarm = yield* Match.value(pending.get(id)).pipe(
      Match.when(undefined, () => Effect.die(`Missing ${id} alarm`)),
      Match.orElse((found) => Effect.succeed(found))
    )

    yield* TestClock.setTime(alarm.runAt)

    const exit = yield* alarm.run.pipe(
      Effect.provideService(currentPass, {
        active: true,
        row: { callback: alarm.name, progress: alarm.progress ?? -1 }
      }),
      Effect.exit
    )

    yield* Match.value(alarm.recurrence).pipe(
      Match.when(
        () => pending.get(id) !== alarm,
        () => Effect.void
      ),
      Match.when(
        () => Exit.isFailure(exit),
        () => Effect.sync(() => void pending.set(id, { ...alarm, runAt: alarm.runAt + 2_000 }))
      ),
      Match.when(undefined, () => Effect.sync(() => void pending.delete(id))),
      Match.orElse((recurrence) =>
        Effect.map(
          nextCallbackRun(alarm.name, recurrence, alarm.scheduledAt, alarm.runAt),
          (next) => void pending.set(id, { ...alarm, scheduledAt: next, runAt: next })
        )
      )
    )
  })

  const next = (id = "drain") => pending.get(id)?.runAt

  return { make, fire, next }
}

it.effect("uses the relative storage wait for a future run and cooldown only for work already due", () =>
  Effect.gen(function* () {
    const alarms = scheduler()
    const worker = yield* Jobs.Worker

    // The remote clock reports times a minute ahead of the coordinator.
    const drain: (typeof worker)["drain"] = (options) =>
      Effect.map(worker.drain(options), (report) => ({
        ...report,
        observedAt: report.observedAt + 60_000,
        nextWakeUp: Match.value(report.nextWakeUp).pipe(
          Match.when(null, () => null),
          Match.orElse((at) => at + 60_000)
        )
      }))

    const remote = Layer.succeed(Jobs.Worker, {
      ...worker,
      drain
    })

    const host = yield* coordinator("remote", remote, { limit: 1 }).pipe(
      Effect.provideService(Callbacks, alarms)
    )

    yield* host.arm
    const job = yield* Work.submit("short", { delay: 200, deadline: 600 })
    yield* host.wake
    yield* alarms.fire()
    expect(alarms.next()).toBe(200)
    yield* alarms.fire()
    expect((yield* job.status)._tag).toBe("Succeeded")
    expect(alarms.next()).toBeUndefined()

    yield* Work.submit("first")
    yield* Work.submit("second")
    yield* host.wake
    yield* alarms.fire()
    expect(alarms.next()).toBe(1_200)
  }).pipe(Effect.provide(services))
)

const setup = Effect.fnUntraced(function* (repairInterval: number, failFirst: boolean = false) {
  const alarms = scheduler()
  const worker = yield* Jobs.Worker
  const outage = MutableRef.make(failFirst)

  const installation = Layer.suspend(() =>
    Boolean.match(MutableRef.getAndSet(outage, false), {
      onFalse: () => Layer.succeed(Jobs.Worker, worker),
      onTrue: () => Layer.effect(Jobs.Worker, Effect.fail("database unavailable"))
    })
  )

  const host = yield* coordinator("remote", installation, { repairInterval }).pipe(
    Effect.provideService(Callbacks, alarms)
  )

  return { ...alarms, ...host }
})

it.effect.each([
  { source: "drain", repairInterval: 60_000 },
  { source: "repair", repairInterval: 1_000 }
])("resumes routing in a fresh installation on the next $source", ({ source, repairInterval }) => {
  const slow = Job.make("Slow", {
    input: Schema.String.pipe(
      Schema.decodeTo(Schema.String, {
        decode: SchemaGetter.transformEffect((value) => Effect.as(Effect.sleep(500), value)),
        encode: SchemaGetter.passthrough()
      })
    )
  })

  const producer = Jobs.client(Jobs.make("Remote").pipe(Jobs.add(slow), Jobs.add(Work))).pipe(
    Layer.provideMerge(TestJobs.layer),
    Layer.merge(RuntimeContext.phantom)
  )

  return Effect.gen(function* () {
    const alarms = scheduler()
    const closed = MutableRef.make(0)

    const installation = Jobs.worker(
      slow.handle(() => Effect.void),
      Work.handle(Effect.succeed),
      { capacity: 1, pollInterval: 100 }
    ).pipe(Layer.tap(() => Effect.addFinalizer(() => Effect.sync(() => MutableRef.increment(closed)))))

    const host = yield* coordinator("remote", installation, {
      limit: 1,
      budget: 1_000,
      repairInterval
    }).pipe(Effect.provideService(Callbacks, alarms))

    yield* host.arm

    yield* Effect.forEach(Array.from({ length: 100 }), () => slow.submit("future", { delay: 60_000 }), {
      discard: true
    })

    const ready = yield* Work.submit("ready")
    yield* host.wake

    const fire = Effect.fnUntraced(function* (id: string) {
      const pass = yield* Effect.forkChild(alarms.fire(id), { startImmediately: true })
      yield* TestClock.adjust(100)
      yield* Fiber.join(pass)
    })

    yield* fire("drain")
    expect(MutableRef.get(closed)).toBe(1)
    expect((yield* ready.status)._tag).toBe("Queued")
    expect(alarms.next()).toBe(1_100)
    yield* fire(source)
    expect(MutableRef.get(closed)).toBe(2)
    expect(yield* ready.status).toMatchObject({ _tag: "Succeeded", attempt: 1 })
  }).pipe(Effect.provide(producer))
})

it.effect("a sibling callback can wake the coordinator without passing on its retry delay", () =>
  Effect.gen(function* () {
    const host = yield* setup(1_000)

    const sibling = Effect.provideService(currentPass, {
      active: true,
      row: { callback: "producer", progress: Number.MAX_SAFE_INTEGER }
    })

    yield* sibling(host.arm)
    expect(host.next("repair")).toBe(1_000)
    const job = yield* Work.submit("short", { delay: 200, deadline: 600 })
    yield* sibling(host.wake)
    expect(host.next()).toBe(0)
    yield* host.fire()
    expect(host.next()).toBe(200)
    yield* host.fire()
    expect((yield* job.status)._tag).toBe("Succeeded")
  }).pipe(Effect.provide(services))
)

it.effect("a drain schedules work beyond the repair interval while repair is backing off", () =>
  Effect.gen(function* () {
    const host = yield* setup(300, true)
    yield* host.arm
    yield* host.fire("repair")
    expect(host.next("repair")).toBe(2_300)
    const job = yield* Work.submit("short", { delay: 400, deadline: 1_000 })
    yield* host.wake
    yield* host.fire()
    expect(host.next()).toBe(700)
    expect(host.next("repair")).toBe(2_300)
    yield* host.fire()
    expect((yield* job.status)._tag).toBe("Succeeded")
  }).pipe(Effect.provide(services))
)

it.effect("a successful repair replaces a failed drain's overdue requested time", () =>
  Effect.gen(function* () {
    const host = yield* setup(1_000, true)
    yield* host.arm
    const job = yield* Work.submit("short", { delay: 1_200, deadline: 1_600 })
    yield* host.wake
    yield* host.fire()
    expect(host.next()).toBe(2_000)
    yield* host.fire("repair")
    expect(host.next()).toBe(1_200)
    expect(host.next("repair")).toBe(2_000)
    yield* host.fire()
    expect((yield* job.status)._tag).toBe("Succeeded")
  }).pipe(Effect.provide(services))
)

it.effect("an ordinary nudge preserves a failed drain's backoff until a successful pass", () =>
  Effect.gen(function* () {
    const host = yield* setup(60_000, true)
    yield* host.arm
    yield* host.wake
    yield* host.fire()
    expect(host.next()).toBe(2_000)
    const job = yield* Work.submit("late")
    yield* host.wake
    expect(host.next()).toBe(2_000)
    yield* host.fire()
    expect((yield* job.status)._tag).toBe("Succeeded")
  }).pipe(Effect.provide(services))
)

it.effect("an empty successful repair frees the drain for the next submission", () =>
  Effect.gen(function* () {
    const host = yield* setup(1_000, true)
    yield* host.arm
    yield* host.wake
    yield* host.fire()
    expect(host.next()).toBe(2_000)
    yield* host.fire("repair")
    const job = yield* Work.submit("short", { deadline: 1_600 })
    yield* host.wake
    expect(host.next()).toBe(1_000)
    yield* host.fire()
    expect((yield* job.status)._tag).toBe("Succeeded")
  }).pipe(Effect.provide(services))
)

it.effect("a commit during the last drain still gets a pass after an empty observation", () =>
  Effect.gen(function* () {
    const alarms = scheduler()
    const worker = yield* Jobs.Worker
    const observed = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()

    const drain: (typeof worker)["drain"] = (options) =>
      worker
        .drain(options)
        .pipe(Effect.tap(Deferred.succeed(observed, undefined)), Effect.tap(Deferred.await(release)))

    const remote = Layer.succeed(Jobs.Worker, {
      ...worker,
      drain
    })

    const host = yield* coordinator("remote", remote).pipe(Effect.provideService(Callbacks, alarms))
    yield* host.arm
    yield* host.wake
    const pass = yield* Effect.forkChild(alarms.fire())
    yield* Deferred.await(observed)
    const job = yield* Work.submit("concurrent")
    yield* host.wake
    yield* Deferred.succeed(release, undefined)
    yield* Fiber.join(pass)
    expect(alarms.next()).toBe(0)
    yield* alarms.fire()
    expect((yield* job.status)._tag).toBe("Succeeded")
  }).pipe(Effect.provide(services))
)
