// @effect-diagnostics unstableApiUsage:off
import * as Cloudflare from "@alchemy.run/cloudflare"
import { fromDurableObjectState } from "@alchemy.run/cloudflare/Workers/DurableObjectState"
import type * as Workers from "@cloudflare/workers-types"
import * as Output from "alchemy/Output"
import { RuntimeContext } from "alchemy/RuntimeContext"
import type { CallbackFactory } from "alchemy/Callback"
import {
  Cause,
  ConfigProvider,
  Context,
  Deferred,
  Effect,
  Exit,
  Layer,
  Logger,
  References,
  Scope
} from "effect"
import * as Request from "effect/http/HttpServerRequest"
import * as Response from "effect/http/HttpServerResponse"
import { expect, it, vi } from "vitest"
import * as Fixtures from "@effect-jobs/playground-contracts/Fixtures"
import { implementation } from "../../src/Worker.js"
import * as Configuration from "../../src/cloudflare/Configuration.js"
import * as DurableWake from "../../src/cloudflare/DurableWake.js"
import * as Demo from "../../src/demo/Manager.js"
import * as RepairShowcase from "../../src/demo/RepairShowcase.js"
import * as Event from "../../src/execution/Event.js"
import { WakeUnavailable } from "../../src/cloudflare/WakeCycle.js"
import { diagnostic } from "../../src/server/HttpDiagnostics.js"

const origin = "https://playground.example"
const canary = "private-host-canary"
const config = (settings: Readonly<Record<string, string>> = {}) =>
  ConfigProvider.fromUnknown(
    {
      ALCHEMY_PHASE: "runtime",
      PG_connectionString: "postgres://fixture:fixture@127.0.0.1:1/fixture",
      SCHEMA: "fixture",
      ORIGIN: origin,
      LOCAL_PRIVATE: "false",
      ENCRYPTION_KEY: "11".repeat(32),
      FINGERPRINT_KEY: "22".repeat(32),
      CURSOR_KEY: "33".repeat(32),
      ...settings
    },
    { preserveEmptyStrings: true }
  )

const logs = (failNestedDiagnostic = false) => {
  const entries: unknown[] = []
  const layer = Logger.layer([
    Logger.make((options) => {
      expect(options.fiber.getRef(References.CurrentLogAnnotations)).toEqual({})
      expect(options.fiber.getRef(References.CurrentLogSpans)).toEqual([])
      expect(options.cause.reasons).toEqual([])
      const [entry] = options.message as ReadonlyArray<{ event: string }>
      entries.push(entry)
      if (failNestedDiagnostic && entry?.event === "playground.http") {
        throw new Error(canary)
      }
    })
  ])
  return { entries, layer }
}

const host = (
  localPrivate: boolean,
  options?: {
    readonly activation?: Effect.Effect<void>
    readonly failNestedDiagnostic?: boolean
  }
) => {
  const capture = logs(options?.failNestedDiagnostic)
  const asset = vi.fn(async (request: globalThis.Request) =>
    globalThis.Response.json({ path: new URL(request.url).pathname })
  )
  const gateway = vi.fn(async () => new globalThis.Response(null, { status: 202 }))
  const activate = vi.fn(async () => undefined)
  // The binding adapter accepts either a native stub or a lazy Effect.
  const demo = options?.failNestedDiagnostic
    ? diagnostic("read", "list", "defect")
    : (options?.activation ?? { activate })
  const kick = vi.fn(async () => undefined)
  const queue = { getByName: () => ({ activate: kick }) }
  const objects = new Map<string, Cloudflare.DurableObjectExport>()
  const workerSelf = Context.Service<
    Cloudflare.Worker,
    Effect.Success<typeof Cloudflare.Worker>
  >("Alchemy::Self<Cloudflare.Worker>")
  const worker = Layer.succeed(workerSelf, {
    bind: () => () => Effect.void,
    export: (name: string, value: unknown) =>
      Effect.sync(() => {
        if (Cloudflare.isDurableObjectExport(value)) {
          objects.set(name, value)
        }
      }),
    durableObjectNamespaces: Output.literal({})
  } as unknown as typeof workerSelf.Service)
  const run = (path: string, method = "GET", signal?: AbortSignal) =>
    Effect.runPromiseExit(
      implementation.pipe(
        Effect.flatMap((worker) => worker.fetch),
        Effect.provideService(
          Request.HttpServerRequest,
          Request.fromWeb(new globalThis.Request(origin + path, { method }))
        ),
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          config({
            LOCAL_PRIVATE: String(localPrivate)
          })
        ),
        Effect.provideService(Cloudflare.WorkerEnvironment, {
          ASSETS: { fetch: asset },
          Gateway: { getByName: () => ({ fetch: gateway }) },
          DemoGenerator: { getByName: () => demo },
          Communications: queue,
          Commerce: queue,
          Media: queue,
          Private: queue,
          SandboxLive: { getByName: () => ({}) }
        }),
        Effect.provide(worker),
        Effect.provide(capture.layer),
        Effect.annotateLogs("cookie", canary),
        Effect.withLogSpan(canary),
        Effect.scoped
      ),
      { signal }
    )
  return {
    run,
    asset,
    gateway,
    activate,
    kick,
    objects,
    capture,
    entries: capture.entries
  }
}

it("keeps reserved asset aliases out of ASSETS, without activating or acquiring authority", async () => {
  const fixture = host(false)
  for (const path of [
    "/jobs?x=1",
    "/jobs.html?x=1",
    "/api?x=1",
    "/api.html?x=1",
    "/demo.html?x=1",
    "/demo/foreign?x=1",
    "/%6aobs",
    "/%2fjobs",
    "/%61pi/changes",
    "//jobs"
  ]) {
    const exit = await fixture.run(path)
    expect(Exit.isSuccess(exit) && exit.value.status, path).toBe(404)
  }
  expect(fixture.asset).not.toHaveBeenCalled()
  expect(fixture.gateway).not.toHaveBeenCalled()
  expect(fixture.activate).not.toHaveBeenCalled()
  expect(fixture.entries).toEqual(
    Array.from({ length: 10 }, () => ({
      event: "playground.http.completed",
      outcome: "response",
      status: 404
    }))
  )
})

it("reports one completion for public static, private and public demo responses", async () => {
  const fixture = host(true)
  for (const path of [
    "/docs?x=1",
    "/jobs/fixture?generation=1",
    "/api/jobs",
    "/api/demo?x=1"
  ]) {
    expect(Exit.isSuccess(await fixture.run(path))).toBe(true)
  }
  for (const path of ["/docs", "/api/demo/jobs"]) {
    expect(Exit.isSuccess(await fixture.run(path, "POST"))).toBe(true)
  }
  expect(fixture.asset.mock.calls.map((call) => call[0].url)).toEqual([
    origin + "/docs?x=1",
    origin + "/jobs"
  ])
  expect(fixture.activate).toHaveBeenCalledTimes(1)
  expect(fixture.gateway).toHaveBeenCalledTimes(2)
  expect(fixture.entries).toEqual(
    [200, 200, 202, 202, 405, 404].map((status) => ({
      event: "playground.http.completed",
      outcome: "response",
      status
    }))
  )
})

it("keeps a diagnostic sink defect behind one sanitized 503 completion", async () => {
  const fixture = host(false, { failNestedDiagnostic: true })
  const exit = await fixture.run("/api/demo")
  expect(Exit.isSuccess(exit) && exit.value.status).toBe(503)
  if (Exit.isSuccess(exit)) {
    expect(await Response.toWeb(exit.value).json()).toEqual({ code: "unavailable" })
  }
  expect(fixture.gateway).not.toHaveBeenCalled()
  expect(fixture.entries).toEqual([
    { event: "playground.http", boundary: "read", operation: "list", outcome: "defect" },
    { event: "playground.http.completed", outcome: "response", status: 503 }
  ])
})

it("keeps cancellation separate from an unavailable response", async () => {
  const interrupt = Cause.interrupt(123)
  for (const cause of [
    interrupt,
    Cause.combine(interrupt, Cause.die(new Error(canary)))
  ]) {
    const fixture = host(false, { activation: Effect.failCause(cause) })
    const exit = await fixture.run("/api/demo")
    expect(Exit.isFailure(exit) && exit.cause.reasons).toEqual(
      Cause.hasInterruptsOnly(cause)
        ? interrupt.reasons
        : [
            ...interrupt.reasons,
            Cause.makeDieReason("Playground request defect during interruption")
          ]
    )
    expect(fixture.gateway).not.toHaveBeenCalled()
    expect(fixture.entries).toEqual([
      {
        event: "playground.http.completed",
        outcome: Cause.hasInterruptsOnly(cause) ? "interrupted" : "mixed-interruption"
      }
    ])
  }
})

it("reports an interrupted fetch once even when interruption cleanup defects", async () => {
  const started = Effect.runSync(Deferred.make<void>())
  const fixture = host(false, {
    activation: Deferred.succeed(started, undefined).pipe(
      Effect.andThen(Effect.never),
      Effect.ensuring(Effect.die(new Error(canary)))
    )
  })
  const controller = new AbortController()
  const result = fixture.run("/api/demo", "GET", controller.signal)
  await Effect.runPromise(Deferred.await(started).pipe(Effect.timeout("1 second")))
  controller.abort()
  const exit = await result
  expect(Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause)).toBe(true)
  expect(Exit.isFailure(exit) && exit.cause.reasons.filter(Cause.isDieReason)).toEqual([
    Cause.makeDieReason("Playground request defect during interruption")
  ])
  expect(fixture.gateway).not.toHaveBeenCalled()
  expect(fixture.entries).toEqual([
    { event: "playground.http.completed", outcome: "mixed-interruption" }
  ])
})

it("validates the captured rotation before returning configuration", async () => {
  const read = (settings?: Record<string, string>) =>
    Effect.runPromiseExit(
      Configuration.configuration.pipe(
        Effect.provideService(ConfigProvider.ConfigProvider, config(settings))
      )
    )
  expect(await read()).toMatchObject({
    _tag: "Success",
    value: { DEMO_ROTATION_MS: 86_400_000 }
  })
  for (const value of ["10000", "86400000", "10001"]) {
    expect(await read({ DEMO_ROTATION_MS: value })).toMatchObject({
      _tag: "Success",
      value: { DEMO_ROTATION_MS: Number(value) }
    })
  }
  for (const value of ["", "no", "9999", "10000.1", "86400001", "Infinity"]) {
    expect(Exit.isFailure(await read({ DEMO_ROTATION_MS: value })), value).toBe(true)
  }
})

it.each(["rejected", "outcome-unknown"] as const)(
  "reports a prepared showcase outcome of %s without rerunning it or skipping the next wake",
  async (showcase) => {
    const fixture = host(false)
    expect(Exit.isSuccess(await fixture.run("/docs"))).toBe(true)
    fixture.entries.length = 0
    const tick = vi.spyOn(Demo, "tick").mockReturnValue(
      Effect.succeed({
        phase: "preparing",
        id: Fixtures.sandbox.ref.sandboxId,
        showcase
      })
    )
    const runShowcase = vi.spyOn(RepairShowcase, "run")
    // Replace PG and the alarm boundary only. The registered demo
    // constructor, tick orchestration, diagnostics and queue kicks are real.
    const event = vi
      .spyOn(Event, "run")
      .mockImplementation(
        <A, E, R>(
          _config: Event.Config,
          _kick: Effect.Effect<void>,
          operation: Effect.Effect<A, E, R>
        ) => Effect.provide(operation, Context.empty() as Context.Context<R>)
      )
    const schedule = vi.fn((_time: number) => Effect.void)
    const wake = vi.spyOn(DurableWake, "make").mockImplementation((_name, run) =>
      // @effect-diagnostics anyUnknownInErrorContext:off
      run({ set: schedule, clear: Effect.void }).pipe(
        Effect.as({ earlier: schedule, set: schedule, clear: Effect.void }),
        Effect.orDie
      )
    )
    try {
      const object = fixture.objects.get("DemoGenerator")!
      await Effect.runPromise(
        object.constructor.pipe(
          Effect.flatMap((initialize) => initialize),
          Effect.provideService(
            Cloudflare.DurableObjectState,
            fromDurableObjectState({
              storage: {}
            } as Workers.DurableObjectState)
          ),
          Effect.provideService(RuntimeContext, {
            Type: "fixture",
            id: "fixture",
            env: {},
            get: () => Effect.undefined,
            set: (key) => Effect.succeed(key)
          }),
          Effect.provide(object.services),
          Effect.provide(fixture.capture.layer),
          Effect.annotateLogs("showcase", canary)
        )
      )
      expect(tick).toHaveBeenCalledExactlyOnceWith("fixture", 86_400_000)
      expect(runShowcase).not.toHaveBeenCalled()
      expect(fixture.kick).toHaveBeenCalledTimes(4)
      expect(schedule).toHaveBeenCalledTimes(2)
      expect(fixture.entries).toEqual([
        { event: "playground.demo.showcase", outcome: showcase }
      ])
    } finally {
      wake.mockRestore()
      event.mockRestore()
      runShowcase.mockRestore()
      tick.mockRestore()
    }
  }
)

it("sanitizes mixed wake failures without confirming progress or collapsing cancellation", async () => {
  const capture = logs()
  const transaction = vi.fn(() => {
    throw new Error("unexpected checkpoint")
  })
  const state = fromDurableObjectState({
    blockConcurrencyWhile: <A>(callback: () => Promise<A>) => callback(),
    storage: { transaction }
  } as unknown as Workers.DurableObjectState)
  const interrupt = Cause.interrupt(123)
  const mixed = Cause.combine(
    interrupt,
    Cause.combine(Cause.fail(canary), Cause.die(canary))
  )
  for (const cause of [interrupt, mixed]) {
    let invoke: Effect.Effect<Exit.Exit<unknown, unknown>> | undefined
    const factory: CallbackFactory = (_name, handler) =>
      Effect.gen(function* () {
        const context =
          yield* Effect.context<
            Exclude<Effect.Services<ReturnType<typeof handler>>, Scope.Scope>
          >()
        invoke = handler(null as never).pipe(
          Effect.scoped,
          Effect.provide(context),
          Effect.exit
        )
        return {
          schedule: () => Effect.die("unexpected schedule"),
          cancel: () => Effect.die("unexpected cancel"),
          getStatus: () => Effect.die("unexpected status")
        }
      })
    const exit = await Effect.runPromise(
      DurableWake.make("probe", () => Effect.failCause(cause)).pipe(
        Effect.andThen(() => invoke ?? Effect.die("callback not registered")),
        Effect.provideService(Cloudflare.DurableObjectState, state),
        Effect.provideService(RuntimeContext, {
          Type: "fixture",
          id: "fixture",
          env: {},
          get: () => Effect.undefined,
          set: (key) => Effect.succeed(key),
          makeCallback: factory
        }),
        Effect.provide(capture.layer),
        Effect.annotateLogs("wake", canary)
      )
    )
    expect(Exit.isFailure(exit) && exit.cause.reasons).toEqual(
      Cause.hasInterruptsOnly(cause)
        ? interrupt.reasons
        : [
            Cause.makeInterruptReason(123),
            Cause.makeFailReason(new WakeUnavailable()),
            Cause.makeDieReason(new WakeUnavailable())
          ]
    )
  }
  expect(transaction).not.toHaveBeenCalled()
  expect(capture.entries).toEqual([
    { event: "playground.wake.failed", outcome: "mixed-interruption" }
  ])
})
