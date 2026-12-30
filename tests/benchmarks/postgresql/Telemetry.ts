import { readFileSync } from "node:fs"
import { loadavg } from "node:os"
import { createHistogram, monitorEventLoopDelay, performance, PerformanceObserver } from "node:perf_hooks"
import * as Array from "effect/Array"
import * as Boolean from "effect/Boolean"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as MutableRef from "effect/MutableRef"
import * as Option from "effect/Option"
import * as Record from "effect/Record"
import * as Str from "effect/String"
import type * as Store from "../../../src/core/Store.ts"

const millis = (n: number) => Math.round(n / 1000) / 1000

export const distribution = () => {
  const histogram = createHistogram()

  const take = () => {
    const result = {
      count: histogram.count,
      meanMs: millis(histogram.mean || 0),
      p50Ms: millis(histogram.percentile(50)),
      p95Ms: millis(histogram.percentile(95)),
      p99Ms: millis(histogram.percentile(99)),
      maxMs: millis(histogram.max)
    }

    histogram.reset()

    return result
  }

  const record = (nanos: bigint) =>
    histogram.record(
      Boolean.match(nanos > 0n, {
        onTrue: () => nanos,
        onFalse: () => 1n
      })
    )

  return {
    record,
    take
  }
}

export const phases = () => {
  const stageStats = () => ({
    duration: distribution(),
    active: new Set<{ readonly start: bigint }>(),
    errors: MutableRef.make(0),
    empty: MutableRef.make(0),
    units: MutableRef.make(0)
  })

  const stats = {
    submit: stageStats(),
    pendingRoutes: stageStats(),
    route: stageStats(),
    candidates: stageStats(),
    claim: stageStats(),
    check: stageStats(),
    handler: stageStats(),
    settle: stageStats(),
    nextWakeUp: stageStats(),
    recover: stageStats(),
    tick: stageStats(),
    drain: stageStats(),
    cleanup: stageStats()
  }

  const measure = <A, E, R>(
    stage: keyof typeof stats,
    effect: Effect.Effect<A, E, R>,
    units: (result: A) => number = () => 1
  ) =>
    Effect.acquireUseRelease(
      Clock.monotonicTimeNanos.pipe(
        Effect.map((start) => {
          const entry = { start }
          stats[stage].active.add(entry)

          return entry
        })
      ),
      () => effect,
      (entry, exit) =>
        Clock.monotonicTimeNanos.pipe(
          Effect.map((end) => {
            const stat = stats[stage]
            stat.active.delete(entry)
            stat.duration.record(end - entry.start)

            Exit.match(exit, {
              onFailure: () => MutableRef.increment(stat.errors),
              onSuccess: (value) => {
                const n = units(value)
                MutableRef.update(stat.units, (previous) => previous + n)
                MutableRef.update(stat.empty, (previous) => previous + Number(n === 0))
              }
            })
          })
        )
    )

  const observe = (store: Store.Service): Store.Service => {
    const pendingRoutes: Store.Service["pendingRoutes"] = (...args) =>
      measure("pendingRoutes", store.pendingRoutes(...args), (page) => page.length)

    const route: Store.Service["route"] = (...args) => measure("route", store.route(...args))

    const candidates: Store.Service["candidates"] = (...args) =>
      measure("candidates", store.candidates(...args), (page) => page.length)

    const claim: Store.Service["claim"] = (...args) =>
      measure("claim", store.claim(...args), (claim) => Number(claim !== undefined))

    const check: Store.Service["check"] = (...args) => measure("check", store.check(...args))

    const settle: Store.Service["settle"] = (...args) => measure("settle", store.settle(...args))

    const nextWakeUp: Store.Service["nextWakeUp"] = (...args) =>
      measure("nextWakeUp", store.nextWakeUp(...args))

    const tick: Store.Service["tick"] = (...args) => measure("tick", store.tick(...args), (n) => n)

    const recover: Store.Service["recover"] = (...args) =>
      measure("recover", store.recover(...args), (n) => n)

    return {
      ...store,
      pendingRoutes,
      route,
      candidates,
      claim,
      check,
      settle,
      nextWakeUp,
      tick,
      recover
    }
  }

  const take = Clock.monotonicTimeNanos.pipe(
    Effect.map((now) =>
      Record.map(stats, (stat) => ({
        ...stat.duration.take(),
        inFlight: stat.active.size,
        oldestMs: millis(
          Array.reduce(Array.fromIterable(stat.active), 0, (max, { start }) =>
            Math.max(max, Number(now - start))
          )
        ),
        errors: MutableRef.getAndSet(stat.errors, 0),
        empty: MutableRef.getAndSet(stat.empty, 0),
        units: MutableRef.getAndSet(stat.units, 0)
      }))
    )
  )

  return { measure, observe, take }
}

// Runnable time awaiting a CPU on Linux distinguishes host contention from
// an event loop that is busy doing its own work. Other hosts omit it.
const schedulerWait = Option.liftThrowable(() =>
  Number(Str.split(readFileSync("/proc/thread-self/schedstat", "utf8"), " ")[1])
)

export const runtime = Effect.acquireRelease(
  Effect.sync(() => {
    const delay = monitorEventLoopDelay({ resolution: 10 })
    const gc = distribution()

    const observer = new PerformanceObserver((list) => {
      Array.forEach(list.getEntries(), (entry) => gc.record(BigInt(Math.round(entry.duration * 1e6))))
    })

    observer.observe({ entryTypes: ["gc"] })
    delay.enable()

    const baseline = () => ({
      cpu: process.cpuUsage(),
      main: process.threadCpuUsage(),
      wait: Option.filter(schedulerWait(), Number.isFinite),
      loop: performance.eventLoopUtilization()
    })

    const previous = MutableRef.make(baseline())

    const take = () => {
      const current = baseline()
      const prior = MutableRef.getAndSet(previous, current)
      const userMs = (current.cpu.user - prior.cpu.user) / 1000
      const systemMs = (current.cpu.system - prior.cpu.system) / 1000
      const loop = performance.eventLoopUtilization(current.loop, prior.loop)
      const wait = Option.zipWith(current.wait, prior.wait, (end, start) => millis(end - start))

      const result = {
        userMs,
        systemMs,
        mainCpuMs: (current.main.user + current.main.system - prior.main.user - prior.main.system) / 1000,
        mainRunnableWaitMs: Option.getOrNull(wait),
        cpuPercent: Math.round((100 * (userMs + systemMs)) / Math.max(1, loop.active + loop.idle)),
        loopBusyPercent: Math.round(loop.utilization * 100),
        loopSamples: delay.count,
        loopP99Ms: Boolean.match(delay.count > 0, {
          onTrue: () => millis(delay.percentile(99)),
          onFalse: () => 0
        }),
        loopMaxMs: millis(delay.max),
        gc: gc.take(),
        heapBytes: process.memoryUsage().heapUsed,
        hostLoad1m: loadavg()[0]
      }

      delay.reset()

      return result
    }

    const close = () => {
      observer.disconnect()
      delay.disable()
    }

    return {
      take,
      close
    }
  }),
  ({ close }) => Effect.sync(close)
)
