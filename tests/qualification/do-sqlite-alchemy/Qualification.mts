import assert from "node:assert/strict"
import { once } from "node:events"
import { existsSync, readdirSync } from "node:fs"
import { createConnection } from "node:net"
import { join } from "node:path"
import { Effect, Schedule, Schema } from "effect"

assert.equal(process.env["ALCHEMY_TEST_DEV"], "true", "refusing to initialize Alchemy outside local mode")
assert.equal(process.env["CI"], "true")
assert.equal(process.env["ALCHEMY_TELEMETRY_DISABLED"], "1")
assert.equal(process.env["JOBS_QUALIFICATION_ROOT"], process.cwd())
assert.equal(process.env["HOME"], join(process.cwd(), "home"))
assert.equal(existsSync(join(process.cwd(), "home", ".alchemy")), false)
assert.equal(existsSync(".env"), false)
assert.equal(existsSync(".alchemy/state"), false)
assert.equal(existsSync(".alchemy/local"), false)

const Test = await import("@alchemy.run/test/Alchemy")
assert.equal(Test.resolveDev({}), true)

const [Alchemy, Cloudflare, Worker] = await Promise.all([
  import("alchemy"),
  import("@alchemy.run/cloudflare"),
  import("./Worker.mjs")
])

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

let deployedUrl: URL | undefined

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
  Effect.tryPromise(async (signal) => {
    assert.ok(deployedUrl)

    const response = await fetch(new URL(path, deployedUrl), {
      method: path.startsWith("/state") ? "GET" : "POST",
      signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
      redirect: "error"
    })

    const text = await response.text()
    assert.equal(response.status, 200, text)

    // Keep extra fields visible to the full snapshot equality checks.
    const body: unknown = JSON.parse(text)
    Schema.asserts(schema, body)

    return body
  }).pipe(Effect.withSpan(`qualification.${path}`))

const stateOf = (path = "/state") => request(path, snapshot)

const completed = Effect.fnUntraced(function* (target: number, path: string = "/state") {
  for (let i = 0; i < 100; i++) {
    const snapshot = yield* stateOf(path)

    if (snapshot.deliveries.length === target && snapshot.alarm === null) {
      return snapshot
    }

    yield* Effect.sleep(100)
  }

  return yield* Effect.die(new Error(`alarm did not finish: ${JSON.stringify(yield* stateOf(path))}`))
})

test(
  "commits SQLite data and callbacks together and drains bounded passes through workerd alarms",
  Effect.gen(function* () {
    const deployed = yield* deploy(stack)
    assert.match(deployed.workerId, /^dev:/)
    assert.deepEqual(Object.keys(deployed.namespaces), ["InvoiceJobs"])
    assert.ok(deployed.url)
    const url = new URL(deployed.url)
    assert.equal(url.protocol, "http:")
    assert.ok(url.hostname === "localhost" || url.hostname === "127.0.0.1")
    assert.ok(url.port)
    assert.equal(url.href, `http://${url.hostname}:${url.port}/`)
    url.hostname = "127.0.0.1"
    deployedUrl = url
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

    assert.equal(yield* request("/rollback", Schema.String), "rolled back")
    assert.equal(yield* request("/mixed", Schema.String), "TransactionRequired")
    assert.deepEqual(yield* stateOf(), empty)
    assert.equal(yield* request("/interrupt", Schema.Boolean), true)
    assert.deepEqual(yield* stateOf(), empty)
    const first = yield* request("/savepoint", Schema.Struct({ id: Schema.String, failure: Schema.String }))
    assert.equal(first.failure, "savepoint")
    const pending = yield* stateOf()
    assert.deepEqual(pending.invoices, [{ id: 1, run: first.id }])
    assert.equal(pending.jobs.length, 1)
    assert.ok(pending.jobs[0])
    assert.equal(pending.jobs[0]._tag, "Scheduled")

    const diagnostics = yield* request(
      "/diagnostics",
      Schema.Struct({ depth: Schema.Int, due: Schema.Int, unsupported: Schema.Int })
    )

    assert.equal(diagnostics.depth, 1)
    assert.equal(diagnostics.due, 0)
    assert.equal(diagnostics.unsupported, 0)
    assert.equal(pending.alarm, pending.jobs[0].availableAt)
    assert.equal(pending.alarm - pending.jobs[0].createdAt, 60_000)
    assert.equal(yield* request("/conflict", Schema.String), "TransactionRequired")
    assert.deepEqual(yield* stateOf(), pending)
    const second = yield* stateOf("/state?tenant=second")
    assert.notEqual(second.object, empty.object)
    assert.deepEqual(second, { ...empty, object: second.object, epoch: second.epoch })
    assert.equal(yield* request("/abort?tenant=second", Schema.String), "reset")
    const resetBeforeCommit = yield* stateOf("/state?tenant=second")
    assert.notEqual(resetBeforeCommit.epoch, second.epoch)
    assert.deepEqual(resetBeforeCommit, { ...second, epoch: resetBeforeCommit.epoch })
    yield* Effect.logInfo("rollback, interruption, savepoint, conflict and object isolation passed")

    const later = yield* request("/produce?tenant=second", Schema.Int)
    const produced = yield* completed(2, "/state?tenant=second")

    const advance = yield* request(
      "/advance?tenant=second",
      Schema.Struct({ before: Schema.Int, requested: Schema.Int, actual: Schema.Int })
    )

    assert.equal(advance.before, later)
    assert.ok(advance.requested < later)
    assert.equal(advance.actual, advance.requested)

    assert.deepEqual(
      produced.deliveries.map((row) => row.id),
      [9, 10]
    )

    assert.ok(produced.jobs.every((row) => row._tag === "Succeeded"))
    yield* Effect.logInfo("a sibling callback advanced the native alarm and both jobs met their deadlines")

    const earlier = yield* request(
      "/earlier?tenant=first",
      Schema.Struct({ before: Schema.Int, now: Schema.Int, after: Schema.Int })
    )

    assert.equal(earlier.before, pending.alarm)
    assert.ok(earlier.after >= earlier.now + 30_000 && earlier.after < pending.alarm)
    assert.equal((yield* request("/cancel", status))._tag, "Cancelled")
    const ids = yield* request("/batch", Schema.Tuple([Schema.String, Schema.String, Schema.String]))
    const initial = yield* stateOf()
    assert.ok(initial.alarm !== null && initial.alarm < earlier.after)
    assert.equal(initial.invoices.length, 5)
    // Cancel the other future invoice. A stale alarm must not run it.
    assert.equal((yield* request("/cancel-later", status))._tag, "Cancelled")

    const after = yield* completed(3)
    assert.equal(after.reminder, true)

    const deliveries = [
      { id: 2, run: ids[0], attempt: 2 },
      { id: 3, run: ids[1], attempt: 1 },
      { id: 4, run: ids[2], attempt: 2 }
    ]

    assert.deepEqual(after.deliveries, deliveries)

    for (const delivery of deliveries) {
      const job = after.jobs.find((row) => row.id === delivery.run)
      assert.ok(job)
      assert.equal(job._tag, "Succeeded")
      assert.equal(job.attempt, delivery.attempt)
      assert.equal(job.recoveries, delivery.id === 4 ? 1 : 0)
      assert.equal(job.result, `sent:${delivery.id}`)
      assert.deepEqual(job.progress, { completed: 2, total: 2 })
      assert.equal(job.events.at(0), "Submitted")
      assert.equal(job.events.at(-1), "Settled")
    }

    yield* Effect.logInfo("alarm retry, sibling callback, heartbeat, bounded pass and lease recovery passed")
    const missed = yield* request("/missed", Schema.String)
    assert.equal((yield* stateOf()).alarm, null)
    assert.ok(yield* request("/repair", alarm))
    const fixed = yield* completed(4)
    assert.deepEqual(fixed.deliveries.at(-1), { id: 5, run: missed, attempt: 1 })
    assert.equal(yield* request("/repair", alarm), null)

    const reset = yield* request("/reset", Schema.String)

    const backoff = yield* request(
      "/recovery",
      Schema.NullOr(Schema.Struct({ before: Schema.Int, after: Schema.Int, requested: Schema.Int }))
    ).pipe(Effect.repeat({ while: (value) => value === null, times: 30, schedule: Schedule.spaced(25) }))

    assert.ok(backoff)
    assert.ok(backoff.before > backoff.requested && backoff.requested > 1)
    assert.equal(backoff.after, backoff.before)
    const restarted = yield* completed(6)
    assert.equal(restarted.object, empty.object)
    assert.notEqual(restarted.epoch, fixed.epoch)

    assert.deepEqual(
      restarted.deliveries.find((row) => row.id === 8),
      { id: 8, run: reset, attempt: 1 }
    )

    const recovered = restarted.jobs.find((row) => row.id === reset)
    assert.ok(recovered)
    assert.equal(recovered.attempt, 2)
    assert.equal(recovered.recoveries, 1)
    assert.equal(recovered.result, "sent:8")
    assert.equal((yield* request("/cancel", status)).id, first.id)
    const history = yield* request("/history", commands)
    assert.equal(history.length, 2)
    assert.ok(history[0])
    assert.equal(history[0].request.target, first.id)
    assert.equal(history[0].result._tag, "Cancelled")
    assert.deepEqual(yield* request("/history?tenant=second", commands), [])
    yield* Effect.logInfo("lost callback repaired; recovery after eviction reused the same delivery ID")

    assert.ok(
      readdirSync(".alchemy/local", { recursive: true }).some((path) => path.toString().endsWith(".sqlite"))
    )

    assert.notEqual(process.env["JOBS_QUALIFICATION_FAIL"], "true", "intentional failure after drain")
  }),
  { timeout: 40_000 }
)

afterAll(
  Effect.gen(function* () {
    yield* destroy(stack)
    assert.equal(existsSync(".alchemy/state/SqliteQualification/qualification"), false)
    const url = deployedUrl

    if (url) {
      yield* Effect.promise(async () => {
        const socket = createConnection({
          host: url.hostname,
          port: Number(url.port),
          signal: AbortSignal.timeout(2_000)
        })

        try {
          await assert.rejects(once(socket, "connect"), { code: "ECONNREFUSED" })
        } finally {
          socket.destroy()
        }
      })
    }

    yield* Effect.logInfo("destroy removed stack state and closed the HTTP listener")
  }),
  { timeout: 15_000 }
)
