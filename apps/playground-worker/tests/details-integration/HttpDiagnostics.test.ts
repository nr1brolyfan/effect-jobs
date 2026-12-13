import { makeRpcStub } from "@alchemy.run/cloudflare/Workers/Rpc"
import * as Fixtures from "@effect-jobs/playground-contracts/Fixtures"
import { JobOperatorResult, Operators } from "@effect-jobs/playground-contracts/Operators"
import { JobRepairResult, Repairs } from "@effect-jobs/playground-contracts/Repairs"
import { routes } from "@effect-jobs/playground-contracts/Routes"
import { JobsRead, PlaygroundError, Scenarios } from "@effect-jobs/playground-contracts/Services"
// @effect-diagnostics unstableApiUsage:off
import { Cause, Deferred, Effect, Exit, Fiber, Layer, Logger, References, Schema, Tracer } from "effect"
import * as HttpResponse from "effect/http/HttpServerResponse"
import * as Reactivity from "effect/reactivity/Reactivity"
import * as Sql from "effect/sql/SqlClient"
import { Connection } from "effect/sql/SqlConnection"
import { ConnectionError, SqlError } from "effect/sql/SqlError"
import { makeCompilerSqlite } from "effect/sql/Statement"
import { TestClock } from "effect/testing"
import { expect, it } from "vitest"
import { LocalPrivate } from "../../src/persistence/authority/PrivateMode.js"
import { Definitions } from "../../src/scenarios/Definitions.js"
import * as Commands from "../../src/server/commands/HttpCommands.js"
import * as RepairHttp from "../../src/server/commands/HttpRepairs.js"
import * as Http from "../../src/server/HttpApplication.js"
import * as PostCommit from "../../src/server/live/PostCommit.js"
import * as Upgrade from "../../src/server/live/Upgrade.js"
import { CursorCodec } from "../../src/server/read/CursorCodec.js"
import * as HttpRead from "../../src/server/read/HttpRead.js"
import * as NativeRead from "../../src/server/read/NativeReadDatabase.js"
import * as Read from "../../src/server/read/PostgreSqlRead.js"
import { Application } from "../../src/server/Services.js"
import * as RepairFixture from "../repairs/Fixtures.js"
import { definitions } from "../scenarios/Setup.js"

const origin = "https://playground.example"
const canary = "private-http-diagnostic-canary"
const access = { sandbox: Fixtures.sandbox }
const sandbox = access.sandbox.ref
const unavailable = new PlaygroundError({ code: "unavailable" })
const defect = new Error(canary)

const capture = () => {
  const events: unknown[] = []

  const layer = Logger.layer([
    Logger.make((options) => {
      expect(options.fiber.getRef(References.CurrentLogAnnotations)).toEqual({})
      expect(options.cause.reasons).toEqual([])
      events.push(...(options.message as ReadonlyArray<unknown>))
    })
  ])

  return { events, layer }
}

const diagnostic = (boundary: string, operation: string, outcome: string) => ({
  event: "playground.http",
  boundary,
  operation,
  outcome
})

const expectUnavailable = async (response: Response) => {
  expect(response.status).toBe(503)
  expect(await response.json()).toEqual({ code: "unavailable" })
}

const readRequest = () =>
  new Request(`${origin}${routes.jobs}?sandboxId=${sandbox.sandboxId}&generation=${sandbox.generation}`, {
    headers: { Cookie: `${Http.credentialCookie}=${canary}` }
  })

it("rejects malformed or ambiguous list filters before a read without logging the query", async () => {
  const logs = capture()
  const read = Layer.mock(JobsRead, { list: () => Effect.die(defect) })

  for (const query of [
    `search=${canary}&search=b`,
    `search=${"a".repeat(129)}`,
    "search=%25",
    "search=ORD&order=ORD-11038",
    "order=ORD-unknown",
    "queue=bad%20name",
    "failure=not%3Aa%3Acode",
    "updatedFrom=0",
    "updatedFrom=1e2",
    "updatedBefore=253402300800000",
    "updatedFrom=30&updatedBefore=30",
    "updatedFrom=31&updatedBefore=30",
    "needsAttention=false"
  ]) {
    const request = new Request(`${readRequest().url}&${query}`)

    const response = await Effect.runPromise(
      HttpRead.handle(access, request, "list").pipe(Effect.provide(read), Effect.provide(logs.layer))
    )

    expect(response.status, query).toBe(400)
    expect(await response.json()).toEqual({ code: "invalid-request" })
  }

  expect(JSON.stringify(logs.events)).not.toContain(canary)
})

it("keeps typed admission unavailability and read defects distinct behind the same HTTP response", async () => {
  const logs = capture()

  const handle = (authenticate: (typeof Application.Service)["authenticate"]) =>
    Http.handle(readRequest(), origin, () => true).pipe(
      Effect.provide(
        Layer.mock(Application, {
          authenticate,
          list: () => Effect.die(defect),
          repairs: Effect.runSync(Effect.service(Repairs).pipe(Effect.provide(Layer.mock(Repairs, {}))))
        })
      ),
      Effect.provideService(LocalPrivate, true),
      Effect.annotateLogs("credential", canary),
      Effect.provide(logs.layer)
    )

  await expectUnavailable(await Effect.runPromise(handle(() => Effect.fail(unavailable))))
  await expectUnavailable(await Effect.runPromise(handle(() => Effect.succeed(access))))

  expect(logs.events).toEqual([
    diagnostic("application", "admission", "unavailable"),
    diagnostic("read", "list", "defect")
  ])
})

it("preserves pure and mixed interruption through the read HTTP boundary", async () => {
  const logs = capture()
  const pure = Cause.interrupt(1)
  const mixed = Cause.combine(pure, Cause.die(defect))

  for (const cause of [pure, mixed]) {
    const exit = await Effect.runPromiseExit(
      HttpRead.handle(access, readRequest(), "list").pipe(
        Effect.provide(Layer.mock(JobsRead, { list: () => Effect.failCause(cause) })),
        Effect.provide(logs.layer)
      )
    )

    expect(Exit.isFailure(exit) && exit.cause.reasons).toEqual(cause.reasons)
  }

  const cancelled = await Effect.runPromise(
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>()

      const fiber = yield* Effect.forkChild(
        HttpRead.handle(access, readRequest(), "list").pipe(
          Effect.provide(
            Layer.mock(JobsRead, {
              list: () =>
                Deferred.succeed(entered, undefined).pipe(
                  Effect.andThen(Effect.never),
                  Effect.ensuring(Effect.die(defect))
                )
            })
          )
        )
      )

      yield* Deferred.await(entered)
      yield* Fiber.interrupt(fiber)

      return yield* Fiber.await(fiber)
    }).pipe(Effect.provide(logs.layer))
  )

  expect(Exit.isFailure(cancelled) && Cause.hasInterrupts(cancelled.cause)).toBe(true)

  expect(Exit.isFailure(cancelled) && cancelled.cause.reasons.filter(Cause.isDieReason)).toEqual([
    Cause.makeDieReason(defect)
  ])

  expect(logs.events).toEqual([
    diagnostic("read", "list", "mixed-interruption"),
    diagnostic("read", "list", "mixed-interruption")
  ])
})

it("distinguishes query unavailability, malformed rows and the owned query deadline", async () => {
  const logs = capture()

  const handle = (execute: (typeof Read.ReadDatabase.Service)["execute"]) =>
    Effect.gen(function* () {
      const read = yield* Read.make({
        schema: "read_test",
        jobsTable: "jobs",
        sandboxesTable: "sandboxes",
        associationsTable: "associations"
      })

      return yield* HttpRead.handle(access, readRequest(), "list").pipe(Effect.provideService(JobsRead, read))
    }).pipe(
      Effect.provideService(Read.ReadDatabase, { execute }),
      Effect.provideService(Definitions, definitions),
      Effect.provide(Layer.mock(CursorCodec, {})),
      Effect.provide(logs.layer)
    )

  await expectUnavailable(await Effect.runPromise(handle(() => Effect.fail(unavailable))))
  await expectUnavailable(await Effect.runPromise(handle(() => Effect.succeed([{ status: canary }]))))
  let cancelled = false

  await expectUnavailable(
    await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(
          handle(() =>
            Effect.never.pipe(
              Effect.onInterrupt(() =>
                Effect.sync(() => {
                  cancelled = true
                })
              )
            )
          )
        )

        yield* TestClock.adjust("2 seconds")

        return yield* Fiber.join(fiber)
      }).pipe(Effect.provide(TestClock.layer()))
    )
  )

  expect(cancelled).toBe(true)

  expect(logs.events).toEqual([
    diagnostic("read-storage", "query", "unavailable"),
    diagnostic("read", "list", "unavailable"),
    diagnostic("read-storage", "decode", "typed-failure"),
    diagnostic("read", "list", "unavailable"),
    diagnostic("read-storage", "query", "timeout"),
    diagnostic("read", "list", "unavailable")
  ])
})

it("maps only SQL failure reasons and suppresses raw SQL child spans at the native adapter", async () => {
  const spans: string[] = []

  const tracer = Tracer.make({
    span: (options) => {
      spans.push(options.name)

      return Tracer.nativeTracer.span(options)
    }
  })

  const sqlError = new SqlError({ reason: new ConnectionError({ cause: defect }) })
  const inputCause = Cause.combine(Cause.combine(Cause.fail(sqlError), Cause.die(defect)), Cause.interrupt(1))

  const client = Layer.effect(
    Sql.SqlClient,
    Effect.gen(function* () {
      const connection = yield* Connection

      return yield* Sql.make({
        acquirer: Effect.succeed(connection),
        compiler: makeCompilerSqlite(),
        driver: "synthetic",
        spanAttributes: [["db.system.name", "synthetic-sql"]]
      })
    })
  ).pipe(
    Layer.provide(Reactivity.layer),
    Layer.provide(Layer.mock(Connection, { execute: () => Effect.failCause(inputCause) }))
  )

  const exit = await Effect.runPromiseExit(
    Effect.gen(function* () {
      yield* Effect.void.pipe(Effect.withSpan("tracer-positive-control"))
      const database = yield* Read.ReadDatabase

      return yield* database.execute({ text: `SELECT '${canary}'`, values: [] })
    }).pipe(
      Effect.provide(NativeRead.layerNoDeps.pipe(Layer.provide(client))),
      Effect.provideService(Tracer.Tracer, tracer)
    )
  )

  expect(Exit.isFailure(exit) && exit.cause.reasons).toEqual(Cause.map(inputCause, () => unavailable).reasons)
  expect(spans).toEqual(["tracer-positive-control"])
})

const operator = {
  sandbox,
  requestId: "operator-diagnostic-control",
  jobId: Fixtures.detail.job.jobId,
  expectedState: "Pending",
  expectedLifecycleVersion: 2,
  action: "cancel"
} as const

const committed = Schema.decodeSync(JobOperatorResult)({
  _tag: "Committed",
  sandbox,
  requestId: operator.requestId,
  action: operator.action,
  sourceJobId: operator.jobId,
  sourceState: operator.expectedState,
  sourceLifecycleVersion: operator.expectedLifecycleVersion,
  resultJobId: operator.jobId,
  resultState: "Cancelled",
  resultLifecycleVersion: 3,
  observedAt: 1
})

const post = (path: string, body: unknown) =>
  new Request(`${origin}${path}`, {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json" },
    body: JSON.stringify(body)
  })

it("returns the committed operator result on hint failures and observes unknown receipts without replay", async () => {
  const logs = capture()
  const calls: string[] = []

  const pending = {
    _tag: "OutcomeUnknown",
    sandbox,
    requestId: operator.requestId
  } as const

  const layer = Layer.mock(Operators, {
    execute: () =>
      Effect.sync(() => {
        calls.push("execute")

        return committed
      }),
    receipt: () =>
      Effect.sync(() => {
        calls.push("receipt")

        return pending
      })
  })

  const send = (namespace: PostCommit.LiveNamespace, operation: Commands.Operation = "operator") =>
    Commands.handle(
      access,
      operation === "operator"
        ? post(routes.operator, operator)
        : post(routes.operatorReceipt, { sandbox, requestId: operator.requestId }),
      operation,
      origin
    ).pipe(Effect.provide([layer, Layer.mock(Scenarios, {}), PostCommit.layer(namespace), logs.layer]))

  const throwingNamespace = {
    getByName: () => {
      calls.push("construct")
      throw defect
    }
  }

  const failingNamespace = {
    getByName: (name: string) => {
      expect(name).toBe(PostCommit.objectName(sandbox))

      return makeRpcStub<ReturnType<PostCommit.LiveNamespace["getByName"]>>({
        notifyCommitted: () => {
          calls.push("dispatch")

          return Promise.reject(defect)
        }
      })
    }
  }

  for (const namespace of [throwingNamespace, failingNamespace]) {
    const response = await Effect.runPromise(send(namespace))
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual(committed)
  }

  const unknown = await Effect.runPromise(send(throwingNamespace, "operatorReceipt"))
  expect(unknown.status).toBe(202)
  expect(await unknown.json()).toEqual(pending)
  expect(calls).toEqual(["execute", "construct", "execute", "dispatch", "receipt"])

  expect(logs.events).toEqual([
    diagnostic("live-hint", "construct", "defect"),
    diagnostic("live-hint", "dispatch", "typed-failure"),
    diagnostic("command", "operatorReceipt", "outcome-unknown")
  ])
})

it("bounds a stalled repair hint and keeps receipt lookup read-only without a hint", async () => {
  const logs = capture()
  const calls: string[] = []
  const command = RepairFixture.command

  const result = Schema.decodeSync(JobRepairResult)({
    _tag: "Committed",
    sandbox: command.sandbox,
    requestId: command.requestId,
    action: command.action,
    sourceJobId: command.jobId,
    sourceState: "Dead",
    sourceLifecycleVersion: 1,
    resultJobId: RepairFixture.successorId,
    observedAt: 1,
    problem: RepairFixture.problem
  })

  const layer = Layer.mock(Repairs, {
    execute: () =>
      Effect.sync(() => {
        calls.push("execute")

        return result
      }),
    receipt: () =>
      Effect.sync(() => {
        calls.push("receipt")

        return result
      })
  })

  const send = (operation: "repair" | "repairReceipt") =>
    RepairHttp.handle(
      { sandbox: { ...Fixtures.sandbox, ref: command.sandbox } },
      operation === "repair"
        ? post(routes.repair, command)
        : post(routes.repairReceipt, {
            sandbox: command.sandbox,
            requestId: command.requestId
          }),
      operation,
      origin
    ).pipe(
      Effect.provide([layer, logs.layer]),
      Effect.provideService(PostCommit.LiveNotifications, {
        committed: () =>
          Effect.never.pipe(
            Effect.onInterrupt(() =>
              Effect.sync(() => {
                calls.push("hint-cancelled")
              })
            )
          )
      })
    )

  const repaired = await Effect.runPromise(
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(send("repair"))
      yield* TestClock.adjust("1 second")

      return yield* Fiber.join(fiber)
    }).pipe(Effect.provide(TestClock.layer()))
  )

  const receipt = await Effect.runPromise(send("repairReceipt"))

  for (const response of [repaired, receipt]) {
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual(result)
  }

  expect(calls).toEqual(["execute", "hint-cancelled", "receipt"])
  expect(logs.events).toEqual([diagnostic("live-hint", "dispatch", "timeout")])
})

it("keeps a synchronous diagnostic sink defect visible after a hint failure", async () => {
  const sinkDefect = new Error("synthetic diagnostic sink defect")

  const exit = await Effect.runPromiseExit(
    PostCommit.notifyCommitted(sandbox).pipe(
      Effect.provideService(PostCommit.LiveNotifications, {
        committed: () => Effect.die(defect)
      }),
      Effect.provide(
        Logger.layer([
          Logger.make(() => {
            throw sinkDefect
          })
        ])
      )
    )
  )

  expect(Exit.isFailure(exit) && Cause.hasDies(exit.cause)).toBe(true)
  expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toBe(sinkDefect)
})

it("keeps authority, construction and forwarding upgrade failures private and does not forward refusals", async () => {
  const logs = capture()
  let forwarded = 0

  const run = (
    authorize: Parameters<typeof Upgrade.upgrade>[3],
    namespace: PostCommit.LiveNamespace,
    requestOrigin = origin
  ) =>
    Upgrade.upgrade(
      new Request(origin + routes.changes, {
        headers: { Origin: requestOrigin, Upgrade: "websocket" }
      }),
      origin,
      namespace,
      authorize
    ).pipe(Effect.provide(logs.layer))

  const namespace = {
    getByName: () => {
      forwarded++

      return {
        fetch: () => Effect.promise(() => Promise.reject(defect)),
        notifyCommitted: () => Effect.void
      }
    }
  }

  const authorized = () => Effect.succeed(access.sandbox)
  const refused = await Effect.runPromise(run(authorized, namespace, "https://foreign.example"))
  expect(refused.status).toBe(400)

  await expectUnavailable(
    await Effect.runPromise(run(() => Effect.fail(new PlaygroundError({ code: "not-found" })), namespace))
  )

  expect(forwarded).toBe(0)

  await expectUnavailable(
    await Effect.runPromise(
      run(authorized, {
        getByName: () => {
          throw defect
        }
      })
    )
  )

  await expectUnavailable(await Effect.runPromise(run(authorized, namespace)))
  expect(forwarded).toBe(1)

  const interruption = await Effect.runPromiseExit(
    run(authorized, {
      getByName: () => ({
        fetch: () => Effect.interrupt,
        notifyCommitted: () => Effect.void
      })
    })
  )

  expect(Exit.isFailure(interruption) && Cause.hasInterruptsOnly(interruption.cause)).toBe(true)

  const liveRefusal = await Effect.runPromise(
    run(authorized, {
      getByName: () => ({
        fetch: () => Effect.succeed(HttpResponse.jsonUnsafe({ code: "limit-reached" }, { status: 429 })),
        notifyCommitted: () => Effect.void
      })
    })
  )

  expect(liveRefusal.status).toBe(429)
  expect(await liveRefusal.json()).toEqual({ code: "limit-reached" })

  expect(logs.events).toEqual([
    diagnostic("upgrade", "authority", "not-found"),
    diagnostic("upgrade", "construct", "defect"),
    diagnostic("upgrade", "forward", "defect")
  ])
})
