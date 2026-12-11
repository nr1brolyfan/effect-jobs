// @effect-diagnostics unstableApiUsage:off
// Real Effect, Alchemy socket/attachment adapters and DurableWake; unit
// boundaries for platform dispatch, storage and PostgreSQL.
import type { SqlClient as SqlClientType } from "effect/sql/SqlClient"
import type { Application as ApplicationType } from "../../src/server/Services.js"
import { onTestFinished, vi } from "vitest"
import * as Cloudflare from "@alchemy.run/cloudflare"
import { fromDurableObjectState } from "@alchemy.run/cloudflare/Workers/DurableObjectState"
import { fromWebSocket } from "@alchemy.run/cloudflare/Workers/WebSocket"
import type * as Workers from "@cloudflare/workers-types"
import { RuntimeContext } from "alchemy/RuntimeContext"
import type { CallbackFactory } from "alchemy/Callback"
import { Clock, ConfigProvider, Effect, Exit, Logger, Scope } from "effect"
import * as HttpRequest from "effect/http/HttpServerRequest"
import * as HttpResponse from "effect/http/HttpServerResponse"
import { TestClock } from "effect/testing"
import * as Fixtures from "@effect-jobs/playground-contracts/Fixtures"
import type { PlaygroundError } from "@effect-jobs/playground-contracts/Services"
import * as Live from "../../src/live/SandboxLive.js"

const controls = vi.hoisted(() => ({
  current: true,
  expiresAt: 0,
  authorizations: 0,
  checks: 0,
  recheck: undefined as Effect.Effect<void, PlaygroundError> | undefined,
  admission: undefined as Effect.Effect<void, PlaygroundError> | undefined,
  upgrade: undefined as
    | Effect.Effect<readonly [HttpResponse.HttpServerResponse, Cloudflare.WebSocket]>
    | undefined
}))
vi.mock("@alchemy.run/cloudflare", async (importOriginal) => {
  const cloudflare = await importOriginal<typeof Cloudflare>()
  return {
    ...cloudflare,
    upgrade: () => {
      if (!controls.upgrade) {
        throw new Error("unexpected socket upgrade")
      }
      return controls.upgrade
    }
  }
})

vi.mock("../../src/execution/Event.js", async () => {
  const { Effect, Layer } = await import("effect")
  const { SqlClient } = await import("effect/sql/SqlClient")
  const { Application } = await import("../../src/server/Services.js")
  const Fixtures = await import("@effect-jobs/playground-contracts/Fixtures")
  // SQL's callable surface is intentionally absent: unexpected queries fail.
  const sql = new Proxy(
    () => {
      throw new Error("unexpected SQL")
    },
    {
      get: (_target, key) => {
        if (key === "unsafe") {
          return (statement: string) =>
            Effect.gen(function* () {
              if (statement.includes('"demo_control"')) {
                controls.authorizations++
                yield* controls.admission ?? Effect.void
                // A missing demo row is the real readyCurrent/Manager unavailable path.
                return []
              }
              if (
                !statement.startsWith("SELECT sandbox_id") ||
                !statement.includes("generation=$2")
              ) {
                throw new Error("unexpected SQL statement")
              }
              controls.checks++
              yield* controls.recheck ?? Effect.void
              return controls.current
                ? [{ sandbox_id: Fixtures.sandbox.ref.sandboxId }]
                : []
            })
        }
        throw new Error("unexpected SQL operation")
      }
    }
  ) as unknown as SqlClientType
  const { LocalPrivate } = await import("../../src/persistence/authority/PrivateMode.js")
  const { Repairs } = await import("@effect-jobs/playground-contracts/Repairs")
  const layer = Layer.mergeAll(
    Layer.succeed(LocalPrivate, true),
    Layer.succeed(SqlClient, sql),
    Layer.mock(Application, {
      repairs: Effect.runSync(
        Effect.service(Repairs).pipe(Effect.provide(Layer.mock(Repairs, {})))
      ),
      authenticate: () =>
        Effect.gen(function* () {
          controls.authorizations++
          yield* controls.admission ?? Effect.void
          return { sandbox: { ...Fixtures.sandbox, expiresAt: controls.expiresAt } }
        })
    })
  )
  return {
    run: <A, E>(
      _config: unknown,
      _kick: unknown,
      operation: Effect.Effect<A, E, SqlClientType | ApplicationType>
    ) => operation.pipe(Effect.provide(layer))
  }
})

export const setupLive = async (options: {
  readonly now: number
  readonly pending?: boolean
  readonly sentAt?: number
  readonly expiresAt?: number
  readonly sequence?: number
  readonly current?: boolean
  readonly alarm?: number | null
  readonly origin?: string
  readonly localPreview?: boolean
  readonly viewers?: boolean
}) => {
  const scope = Scope.makeUnsafe()
  onTestFinished(() => Effect.runPromise(Scope.close(scope, Exit.void)))
  const clock = await Effect.runPromise(
    Effect.provideService(TestClock.make(), Scope.Scope, scope)
  )
  await Effect.runPromise(clock.setTime(options.now))
  controls.current = options.current ?? true
  controls.expiresAt = options.expiresAt ?? options.now + 60000
  controls.authorizations = 0
  controls.checks = 0
  controls.recheck = undefined
  controls.admission = undefined
  let attachment: unknown = {
    sandbox: Fixtures.sandbox.ref,
    expiresAt: controls.expiresAt,
    sequence: options.sequence ?? 1,
    sentAt: options.sentAt ?? options.now,
    pending: options.pending ?? false
  }
  const events: string[] = []
  const messages: string[] = []
  const closes: Array<number | undefined> = []
  const closeCalls: Array<number | undefined> = []
  const warnings: unknown[] = []
  let alarm = options.alarm ?? null
  let callback: Effect.Effect<Exit.Exit<void, unknown>> | undefined
  const rawSocket = {
    readyState: 1,
    send: (message: string) => {
      events.push("send:attempt")
      if (rawSocket.readyState !== 1 && !awaitingReply) {
        throw new TypeError("socket is not writable")
      }
      events.push("send")
      messages.push(message)
    },
    close: (code?: number) => {
      closeCalls.push(code)
      if (
        code !== undefined &&
        (code < 1000 || code >= 5000 || [1004, 1005, 1006, 1015].includes(code))
      ) {
        throw new DOMException("invalid close code", "InvalidAccessError")
      }
      if (rawSocket.readyState === 3 || (rawSocket.readyState === 2 && !awaitingReply)) {
        return
      }
      closes.push(code)
      rawSocket.readyState = awaitingReply ? 3 : 2
      awaitingReply = false
    },
    serializeAttachment: (value: unknown) => {
      attachment = structuredClone(value)
    },
    deserializeAttachment: () => structuredClone(attachment)
  }
  let awaitingReply = false
  const socket = fromWebSocket(rawSocket as unknown as Workers.WebSocket)
  let accepted = options.viewers !== false
  controls.upgrade = Effect.sync(() => {
    accepted = true
    return [HttpResponse.empty({ status: 101 }), socket] as const
  })
  const values = new Map<string, unknown>([
    ["scope", Fixtures.sandbox.ref],
    ["dirty", true]
  ])
  const rawStorage = {
    get: async (key: string) => values.get(key),
    put: async (key: string, value: unknown) => {
      if (key === "dirty") {
        events.push(`${key}:${String(value)}`)
      }
      values.set(key, value)
    },
    delete: async (key: string) => values.delete(key),
    transaction: async <A>(body: (storage: unknown) => Promise<A>) => body(rawStorage),
    sql: {}
  }
  // Partial native FFI objects are confined to this unit fixture. The released
  // adapters own Effect and attachment conversion; this is not a DO emulator.
  let gate: Promise<unknown> | undefined
  const waitForGate = async () => {
    while (gate) {
      await gate
    }
  }
  const state = fromDurableObjectState({
    storage: rawStorage,
    blockConcurrencyWhile: async <A>(body: () => Promise<A>) => {
      while (gate) {
        await gate
      }
      const active = Promise.resolve().then(body)
      gate = active
      try {
        return await active
      } finally {
        gate = undefined
      }
    },
    getWebSockets: () => (accepted ? [rawSocket] : [])
  } as unknown as Workers.DurableObjectState)
  const makeCallback: CallbackFactory = (_name, handler) =>
    Effect.gen(function* () {
      const context =
        yield* Effect.context<
          Exclude<Effect.Services<ReturnType<typeof handler>>, Scope.Scope>
        >()
      callback = handler(null as never).pipe(
        Effect.scoped,
        Effect.provide(context),
        Effect.asVoid,
        Effect.exit
      )
      return {
        schedule: (_id, request) =>
          Effect.sync(() => {
            alarm = Number(request.at)
          }),
        cancel: () =>
          Effect.sync(() => {
            alarm = null
          }),
        getStatus: () =>
          Effect.sync(() =>
            alarm === null
              ? undefined
              : {
                  scheduledAt: alarm,
                  attempts: 0,
                  parked: false,
                  progress: undefined,
                  retryAt: undefined
                }
          )
      }
    })
  const runtime = RuntimeContext.of({
    Type: "unit",
    id: "unit",
    env: {},
    get: () => Effect.undefined,
    set: (id) => Effect.succeed(id),
    makeCallback
  })
  const provider = ConfigProvider.fromUnknown({
    PG_connectionString: "postgres://unit:unit@127.0.0.1:1/unit",
    SCHEMA: "unit",
    ORIGIN: options.origin ?? "https://example.test",
    LOCAL_PREVIEW: options.localPreview ? "true" : "false",
    ENCRYPTION_KEY: "a".repeat(64),
    FINGERPRINT_KEY: "b".repeat(64),
    CURSOR_KEY: "c".repeat(64)
  })
  const withKernel = <A, E>(
    effect: Effect.Effect<A, E, RuntimeContext | Cloudflare.DurableObjectState>
  ) =>
    effect.pipe(
      Effect.provideService(RuntimeContext, runtime),
      Effect.provideService(Cloudflare.DurableObjectState, state),
      Effect.provideService(Clock.Clock, clock),
      Effect.provide(Logger.layer([Logger.make((entry) => warnings.push(entry.message))]))
    )
  const run = async <A, E>(
    effect: Effect.Effect<A, E, RuntimeContext | Cloudflare.DurableObjectState>
  ) => {
    await waitForGate()
    return Effect.runPromise(withKernel(effect))
  }
  const initialize = await Effect.runPromise(
    Live.implementation.pipe(
      Effect.provideService(Cloudflare.DurableObjectState, state),
      Effect.provideService(ConfigProvider.ConfigProvider, provider)
    )
  )
  const object = await run(initialize)
  const alarmPass = async () => {
    if (!callback) {
      throw new Error("live callback was not registered")
    }
    // Its generic services were fixed by initialize above. Invocation remains a
    // unit boundary, explicitly separate from native callback dispatch proof.
    if (alarm === null || alarm > clock.currentTimeMillisUnsafe()) {
      throw new Error("no live alarm is due")
    }
    alarm = null
    return run(callback)
  }
  return {
    object,
    run,
    alarmPass,
    socket,
    peerClose: (receivedFrame: boolean) => {
      awaitingReply = receivedFrame && rawSocket.readyState === 1
      rawSocket.readyState = awaitingReply ? 2 : 3
    },
    attachment: () => rawSocket.deserializeAttachment(),
    fetch: (request: Request) =>
      run(
        Effect.exit(
          Effect.provideService(
            object.fetch,
            HttpRequest.HttpServerRequest,
            HttpRequest.fromWeb(request)
          )
        )
      ),
    advance: (millis: number) => Effect.runPromise(clock.adjust(millis)),
    events,
    messages,
    closes,
    closeCalls,
    warnings,
    storage: values,
    alarm: () => alarm
  }
}

export { controls }
