import assert from "node:assert/strict"
import { once } from "node:events"
import { existsSync, readdirSync } from "node:fs"
import { createConnection } from "node:net"
import { join } from "node:path"
import { Effect } from "effect"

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

const request = (path: string) =>
  Effect.tryPromise(async (signal) => {
    assert.ok(deployedUrl)

    const response = await fetch(new URL(path, deployedUrl), {
      method: path.startsWith("/state") ? "GET" : "POST",
      signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
      redirect: "error"
    })

    const text = await response.text()
    assert.equal(response.status, 200, text)

    return JSON.parse(text)
  }).pipe(Effect.withSpan(`qualification.${path}`))

const completed = Effect.fnUntraced(function* (target: number) {
  for (let i = 0; i < 100; i++) {
    const snapshot = yield* request("/state")

    if (snapshot.deliveries.length === target && snapshot.alarm === null) {
      return snapshot
    }

    yield* Effect.sleep(100)
  }

  return yield* Effect.die(new Error(`alarm did not finish: ${JSON.stringify(yield* request("/state"))}`))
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

    const empty = yield* request("/state")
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

    assert.equal(yield* request("/rollback"), "rolled back")
    assert.deepEqual(yield* request("/state"), empty)
    assert.equal(yield* request("/interrupt"), true)
    assert.deepEqual(yield* request("/state"), empty)
    const first = yield* request("/savepoint")
    assert.equal(first.failure, "savepoint")
    const pending = yield* request("/state")
    assert.deepEqual(pending.invoices, [{ id: 1, run: first.id }])
    assert.equal(pending.jobs.length, 1)
    assert.equal(pending.jobs[0]._tag, "Scheduled")
    const diagnostics = yield* request("/diagnostics")
    assert.equal(diagnostics.depth, 1)
    assert.equal(diagnostics.due, 0)
    assert.equal(diagnostics.unsupported, 0)
    assert.equal(pending.alarm, pending.jobs[0].availableAt)
    assert.equal(pending.alarm - pending.jobs[0].createdAt, 60_000)
    assert.equal(yield* request("/conflict"), "TransactionRequired")
    assert.deepEqual(yield* request("/state"), pending)
    const second = yield* request("/state?tenant=second")
    assert.notEqual(second.object, empty.object)
    assert.deepEqual(second, { ...empty, object: second.object, epoch: second.epoch })
    assert.equal(yield* request("/abort?tenant=second"), "reset")
    const resetBeforeCommit = yield* request("/state?tenant=second")
    assert.notEqual(resetBeforeCommit.epoch, second.epoch)
    assert.deepEqual(resetBeforeCommit, { ...second, epoch: resetBeforeCommit.epoch })
    yield* Effect.logInfo("rollback, interruption, savepoint, conflict and object isolation passed")

    const earlier = yield* request("/earlier?tenant=first")
    assert.equal(earlier.before, pending.alarm)
    assert.ok(earlier.after >= earlier.now + 30_000 && earlier.after < pending.alarm)
    assert.equal((yield* request("/cancel"))._tag, "Cancelled")
    const ids = yield* request("/batch")
    const initial = yield* request("/state")
    assert.ok(initial.alarm < earlier.after)
    assert.equal(initial.invoices.length, 5)
    // Cancel the other future invoice. A stale alarm must not run it.
    assert.equal((yield* request("/cancel-later"))._tag, "Cancelled")

    const after = yield* completed(3)
    assert.equal(after.reminder, true)

    const deliveries = [
      { id: 2, run: ids[0], attempt: 2 },
      { id: 3, run: ids[1], attempt: 1 },
      { id: 4, run: ids[2], attempt: 2 }
    ]

    assert.deepEqual(after.deliveries, deliveries)

    for (const delivery of deliveries) {
      const job = after.jobs.find((row: { id: string }) => row.id === delivery.run)
      assert.equal(job._tag, "Succeeded")
      assert.equal(job.attempt, delivery.attempt)
      assert.equal(job.recoveries, delivery.id === 4 ? 1 : 0)
      assert.equal(job.result, `sent:${delivery.id}`)
      assert.deepEqual(job.progress, { completed: 2, total: 2 })
      assert.equal(job.events.at(0), "Submitted")
      assert.equal(job.events.at(-1), "Settled")
    }

    yield* Effect.logInfo("alarm retry, sibling callback, heartbeat, bounded pass and lease recovery passed")
    const missed = yield* request("/missed")
    assert.equal((yield* request("/state")).alarm, null)
    assert.ok(yield* request("/repair"))
    const fixed = yield* completed(4)
    assert.deepEqual(fixed.deliveries.at(-1), { id: 5, run: missed, attempt: 1 })
    assert.equal(yield* request("/repair"), null)

    const reset = yield* request("/reset")
    const restarted = yield* completed(5)
    assert.equal(restarted.object, empty.object)
    assert.notEqual(restarted.epoch, fixed.epoch)
    assert.deepEqual(restarted.deliveries.at(-1), { id: 8, run: reset, attempt: 1 })
    const recovered = restarted.jobs.find((row: { id: string }) => row.id === reset)
    assert.equal(recovered.attempt, 2)
    assert.equal(recovered.recoveries, 1)
    assert.equal(recovered.result, "sent:8")
    assert.equal((yield* request("/cancel")).id, first.id)
    const history = yield* request("/history")
    assert.equal(history.length, 2)
    assert.equal(history[0].request.target, first.id)
    assert.equal(history[0].result._tag, "Cancelled")
    assert.deepEqual(yield* request("/history?tenant=second"), [])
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
