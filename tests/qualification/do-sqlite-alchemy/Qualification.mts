import { once } from "node:events"
import { existsSync, readdirSync } from "node:fs"
import { createConnection } from "node:net"
import { join } from "node:path"
import { assert } from "chai"
import * as Array from "effect/Array"
import * as Boolean from "effect/Boolean"
import * as Config from "effect/Config"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Predicate from "effect/Predicate"
import * as Record from "effect/Record"
import * as Ref from "effect/Ref"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import * as String from "effect/String"

const initialize = Effect.gen(function* () {
  assert.strictEqual(
    yield* Config.String("ALCHEMY_TEST_DEV"),
    "true",
    "refusing to initialize Alchemy outside local mode"
  )

  assert.strictEqual(yield* Config.String("CI"), "true")
  assert.strictEqual(yield* Config.String("ALCHEMY_TELEMETRY_DISABLED"), "1")
  assert.strictEqual(yield* Config.String("JOBS_QUALIFICATION_ROOT"), process.cwd())
  assert.strictEqual(yield* Config.String("HOME"), join(process.cwd(), "home"))
  assert.strictEqual(existsSync(join(process.cwd(), "home", ".alchemy")), false)
  assert.strictEqual(existsSync(".env"), false)
  assert.strictEqual(existsSync(".alchemy/state"), false)
  assert.strictEqual(existsSync(".alchemy/local"), false)

  const Test = yield* Effect.promise(() => import("@alchemy.run/test/Alchemy"))
  assert.strictEqual(Test.resolveDev({}), true)

  const Alchemy = Effect.promise(() => import("alchemy"))

  const Cloudflare = Effect.promise(() => import("@alchemy.run/cloudflare"))

  const Worker = Effect.promise(() => import("./Worker.mjs"))

  const modules = yield* Effect.all(
    {
      Alchemy,
      Cloudflare,
      Worker
    },
    { concurrency: "unbounded" }
  )

  return { ...modules, Test, deployedUrl: yield* Ref.make(Option.none<URL>()) }
})

// oxlint-disable-next-line effect-jobs/no-run-effect -- Alchemy registration must complete during module loading.
const registration = Effect.runPromise(initialize)
// oxlint-disable-next-line effect-jobs/no-await -- The test runner discovers hooks only after this guarded bootstrap.
const { Alchemy, Cloudflare, Worker, Test, deployedUrl } = await registration

const providers = Cloudflare.providers()
const state = Alchemy.localState()
const stage = "qualification"
const { test, deploy, destroy, afterAll } = Test.make({ providers, state, stage })

const stack = Alchemy.Stack(
  "SqliteQualification",
  { providers, state },
  Effect.gen(function* () {
    const worker = yield* Worker.default

    return { url: worker.url, workerId: worker.workerId, namespaces: worker.durableObjectNamespaces }
  })
)

const invoice = Schema.Struct({ id: Schema.Int, run: Schema.String })
const status = Schema.Struct({ id: Schema.String, _tag: Schema.String })
const alarm = Schema.NullOr(Schema.Int)

const snapshot = Schema.Struct({
  object: Schema.String,
  epoch: Schema.String,
  invoices: Schema.Array(invoice),
  deliveries: Schema.Array(Schema.Struct({ ...invoice.fields, attempt: Schema.Int })),
  jobs: Schema.Array(
    Schema.Struct({
      ...status.fields,
      createdAt: Schema.Int,
      availableAt: Schema.Int,
      attempt: Schema.Int,
      recoveries: Schema.Int,
      result: Schema.NullOr(Schema.String),
      progress: Schema.NullOr(Schema.Struct({ completed: Schema.Int, total: Schema.Int })),
      events: Schema.Array(Schema.String)
    })
  ),
  alarm,
  reminder: Schema.Boolean
})

const commands = Schema.Array(
  Schema.Struct({
    request: Schema.Struct({ target: Schema.String }),
    result: Schema.Struct({ _tag: Schema.String })
  })
)

const request = <A,>(path: string, schema: Schema.Schema<A>) =>
  Effect.gen(function* () {
    const url = yield* Effect.fromOption(yield* Ref.get(deployedUrl))

    const response = yield* Effect.tryPromise((signal) =>
      // oxlint-disable-next-line effecttsgo/global-fetch-in-effect -- Exercise Bun fetch against workerd with a shared abort signal and redirect rejection.
      fetch(new URL(path, url), {
        method: Boolean.match(String.startsWith(path, "/state"), {
          onTrue: () => "GET",
          onFalse: () => "POST"
        }),
        signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
        redirect: "error"
      })
    )

    const text = yield* Effect.tryPromise(() => response.text())
    assert.strictEqual(response.status, 200, text)
    // Keep extra fields visible to the full snapshot equality checks.
    const body = yield* Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown))(text)
    Schema.asserts(schema, body)

    return body
  }).pipe(Effect.withSpan(`qualification.${path}`))

const stateOf = (path = "/state") => request(path, snapshot)

const completed = Effect.fnUntraced(function* (target: number, path: string = "/state") {
  const done = (state: typeof snapshot.Type) => state.deliveries.length === target && state.alarm === null

  const result = yield* stateOf(path).pipe(
    Effect.repeat({ until: done, times: 99, schedule: Schedule.spaced(100) })
  )

  return yield* Boolean.match(done(result), {
    onTrue: () => Effect.succeed(result),
    onFalse: () =>
      Effect.gen(function* () {
        yield* Effect.sleep(100)
        const last = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(yield* stateOf(path))

        return yield* Effect.die(new Error(`alarm did not finish: ${last}`))
      })
  })
})

test(
  "commits SQLite data and callbacks together and drains bounded passes through workerd alarms",
  Effect.gen(function* () {
    const deployed = yield* deploy(stack)
    assert.match(deployed.workerId, /^dev:/)
    assert.deepEqual(Record.keys(deployed.namespaces), ["InvoiceJobs"])
    assert.ok(deployed.url)
    const url = new URL(deployed.url)
    assert.strictEqual(url.protocol, "http:")
    assert.ok(url.hostname === "localhost" || url.hostname === "127.0.0.1")
    assert.ok(url.port)
    assert.strictEqual(url.href, `http://${url.hostname}:${url.port}/`)
    yield* Ref.set(deployedUrl, Option.some(new URL(`http://127.0.0.1:${url.port}/`)))
    assert.ok(existsSync(".alchemy/state/SqliteQualification/qualification"))

    const empty = yield* stateOf()
    assert.match(empty.object, /^[a-f0-9]{64}$/)

    assert.deepEqual(empty, {
      object: empty.object,
      epoch: empty.epoch,
      invoices: [],
      deliveries: [],
      jobs: [],
      alarm: null,
      reminder: false
    })

    assert.strictEqual(yield* request("/rollback", Schema.String), "rolled back")
    assert.strictEqual(yield* request("/mixed", Schema.String), "TransactionRequired")
    assert.deepEqual(yield* stateOf(), empty)
    assert.strictEqual(yield* request("/interrupt", Schema.Boolean), true)
    assert.deepEqual(yield* stateOf(), empty)
    const first = yield* request("/savepoint", Schema.Struct({ id: Schema.String, failure: Schema.String }))
    assert.strictEqual(first.failure, "savepoint")
    const pending = yield* stateOf()
    assert.deepEqual(pending.invoices, [{ id: 1, run: first.id }])
    assert.strictEqual(pending.jobs.length, 1)
    assert.ok(pending.jobs[0])
    assert.strictEqual(pending.jobs[0]._tag, "Scheduled")

    const diagnostics = yield* request(
      "/diagnostics",
      Schema.Struct({ depth: Schema.Int, due: Schema.Int, unsupported: Schema.Int })
    )

    assert.strictEqual(diagnostics.depth, 1)
    assert.strictEqual(diagnostics.due, 0)
    assert.strictEqual(diagnostics.unsupported, 0)
    assert.ok(pending.alarm !== null)
    assert.strictEqual(pending.alarm, pending.jobs[0].availableAt)
    assert.strictEqual(pending.alarm - pending.jobs[0].createdAt, 60_000)
    assert.strictEqual(yield* request("/conflict", Schema.String), "TransactionRequired")
    assert.deepEqual(yield* stateOf(), pending)
    const second = yield* stateOf("/state?tenant=second")
    assert.notStrictEqual(second.object, empty.object)
    assert.deepEqual(second, { ...empty, object: second.object, epoch: second.epoch })
    assert.strictEqual(yield* request("/abort?tenant=second", Schema.String), "reset")
    const resetBeforeCommit = yield* stateOf("/state?tenant=second")
    assert.notStrictEqual(resetBeforeCommit.epoch, second.epoch)
    assert.deepEqual(resetBeforeCommit, { ...second, epoch: resetBeforeCommit.epoch })
    yield* Effect.logInfo("rollback, interruption, savepoint, conflict and object isolation passed")

    const later = yield* request("/produce?tenant=second", Schema.Int)
    const produced = yield* completed(2, "/state?tenant=second")

    const advance = yield* request(
      "/advance?tenant=second",
      Schema.Struct({ before: Schema.Int, requested: Schema.Int, actual: Schema.Int })
    )

    assert.strictEqual(advance.before, later)
    assert.ok(advance.requested < later)
    assert.strictEqual(advance.actual, advance.requested)

    assert.deepEqual(
      Array.map(produced.deliveries, (row) => row.id),
      [9, 10]
    )

    assert.ok(Array.every(produced.jobs, Predicate.isTagged("Succeeded")))
    yield* Effect.logInfo("a sibling callback advanced the native alarm and both jobs met their deadlines")

    const earlier = yield* request(
      "/earlier?tenant=first",
      Schema.Struct({ before: Schema.Int, now: Schema.Int, after: Schema.Int })
    )

    assert.strictEqual(earlier.before, pending.alarm)
    assert.ok(earlier.after >= earlier.now + 30_000 && earlier.after < pending.alarm)
    assert.strictEqual((yield* request("/cancel", status))._tag, "Cancelled")
    const ids = yield* request("/batch", Schema.Tuple([Schema.String, Schema.String, Schema.String]))
    const initial = yield* stateOf()
    assert.ok(initial.alarm !== null && initial.alarm < earlier.after)
    assert.strictEqual(initial.invoices.length, 5)
    // Cancel the other future invoice. A stale alarm must not run it.
    assert.strictEqual((yield* request("/cancel-later", status))._tag, "Cancelled")

    const after = yield* completed(3)
    assert.strictEqual(after.reminder, true)

    const deliveries = [
      { id: 2, run: ids[0], attempt: 2 },
      { id: 3, run: ids[1], attempt: 1 },
      { id: 4, run: ids[2], attempt: 2 }
    ]

    assert.deepEqual(after.deliveries, deliveries)

    Array.forEach(deliveries, (delivery) => {
      const job = Option.getOrUndefined(Array.findFirst(after.jobs, (row) => row.id === delivery.run))
      assert.ok(job)
      assert.strictEqual(job._tag, "Succeeded")
      assert.strictEqual(job.attempt, delivery.attempt)

      assert.strictEqual(
        job.recoveries,
        Boolean.match(delivery.id === 4, { onTrue: () => 1, onFalse: () => 0 })
      )

      assert.strictEqual(job.result, `sent:${delivery.id}`)
      assert.deepEqual(job.progress, { completed: 2, total: 2 })
      assert.strictEqual(Option.getOrUndefined(Array.head(job.events)), "Submitted")
      assert.strictEqual(Option.getOrUndefined(Array.last(job.events)), "Settled")
    })

    yield* Effect.logInfo("alarm retry, sibling callback, heartbeat, bounded pass and lease recovery passed")
    const missed = yield* request("/missed", Schema.String)
    assert.strictEqual((yield* stateOf()).alarm, null)
    assert.ok(yield* request("/repair", alarm))
    const fixed = yield* completed(4)
    assert.deepEqual(Option.getOrUndefined(Array.last(fixed.deliveries)), { id: 5, run: missed, attempt: 1 })
    assert.strictEqual(yield* request("/repair", alarm), null)

    const reset = yield* request("/reset", Schema.String)

    const backoff = yield* request(
      "/recovery",
      Schema.NullOr(Schema.Struct({ before: Schema.Int, after: Schema.Int, requested: Schema.Int }))
    ).pipe(Effect.repeat({ while: (value) => value === null, times: 30, schedule: Schedule.spaced(25) }))

    assert.ok(backoff)
    assert.ok(backoff.before > backoff.requested && backoff.requested > 1)
    assert.strictEqual(backoff.after, backoff.before)
    const restarted = yield* completed(6)
    assert.strictEqual(restarted.object, empty.object)
    assert.notStrictEqual(restarted.epoch, fixed.epoch)

    assert.deepEqual(Option.getOrUndefined(Array.findFirst(restarted.deliveries, (row) => row.id === 8)), {
      id: 8,
      run: reset,
      attempt: 1
    })

    const recovered = Option.getOrUndefined(Array.findFirst(restarted.jobs, (row) => row.id === reset))
    assert.ok(recovered)
    assert.strictEqual(recovered.attempt, 2)
    assert.strictEqual(recovered.recoveries, 1)
    assert.strictEqual(recovered.result, "sent:8")
    assert.strictEqual((yield* request("/cancel", status)).id, first.id)
    const history = yield* request("/history", commands)
    assert.strictEqual(history.length, 2)
    assert.ok(history[0])
    assert.strictEqual(history[0].request.target, first.id)
    assert.strictEqual(history[0].result._tag, "Cancelled")
    assert.deepEqual(yield* request("/history?tenant=second", commands), [])
    yield* Effect.logInfo("lost callback repaired; recovery after eviction reused the same delivery ID")

    assert.ok(
      Array.some(readdirSync(".alchemy/local", { recursive: true, encoding: "utf8" }), (path) =>
        String.endsWith(path, ".sqlite")
      )
    )

    assert.notStrictEqual(
      yield* Config.String("JOBS_QUALIFICATION_FAIL").pipe(Config.withDefault("")),
      "true",
      "intentional failure after drain"
    )
  }),
  { timeout: 40_000 }
)

afterAll(
  Effect.gen(function* () {
    yield* destroy(stack)
    assert.strictEqual(existsSync(".alchemy/state/SqliteQualification/qualification"), false)

    yield* Option.match(yield* Ref.get(deployedUrl), {
      onNone: () => Effect.void,
      onSome: (url) =>
        Effect.acquireUseRelease(
          Effect.sync(() =>
            createConnection({
              host: url.hostname,
              port: Number(url.port),
              signal: AbortSignal.timeout(2_000)
            })
          ),
          (socket) =>
            Effect.tryPromise(() => once(socket, "connect")).pipe(
              Effect.match({
                onFailure: ({ cause }) => assert.include(cause, { code: "ECONNREFUSED" }),
                onSuccess: () => assert.fail("The listener still accepts connections")
              })
            ),
          (socket) => Effect.sync(() => socket.destroy())
        )
    })

    yield* Effect.logInfo("destroy removed stack state and closed the HTTP listener")
  }),
  { timeout: 15_000 }
)
