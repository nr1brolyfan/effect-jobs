import assert from "node:assert/strict"
import { once } from "node:events"
import { existsSync } from "node:fs"
import { createConnection } from "node:net"
import { join } from "node:path"
import { Clock, Effect, Match, Schedule, Schema } from "effect"
import type { InvoiceJobs } from "./Worker.mjs"

assert.equal(process.env.ALCHEMY_TEST_DEV, "true", "run the local launcher")
assert.equal(process.env.ALCHEMY_TELEMETRY_DISABLED, "1")
assert.equal(process.env.HOME, join(process.cwd(), "home"))
assert.equal(existsSync(".alchemy/state"), false)
assert.equal(existsSync(".alchemy/local"), false)
assert.equal(existsSync(".env"), false)

const [Test, Alchemy, Cloudflare] = await Promise.all([
  import("@alchemy.run/test/Alchemy"),
  import("alchemy"),
  import("@alchemy.run/cloudflare")
])

assert.equal(Test.resolveDev({}), true)

const providers = Cloudflare.providers()
const state = Alchemy.localState()
const stage = "packed-example"
const { test, deploy, destroy, afterAll } = Test.make({ providers, state, stage })

const stack = Alchemy.Stack(
  "InvoiceExample",
  { providers, state },
  Effect.gen(function* () {
    return yield* Cloudflare.Worker("InvoiceWorker", {
      main: join(import.meta.dirname, "Worker.mts"),
      // Only the object's native alarm can wake the scheduler in this test.
      crons: [],
      env: {
        INVOICES: Cloudflare.DurableObject<InvoiceJobs>("InvoiceJobs", {
          storage: "sqlite"
        })
      },
      compatibility: { date: "2026-10-01" },
      dev: { host: "127.0.0.1", port: 0 }
    })
  })
)

let listener: URL | undefined

const request = (url: URL, path: string, init?: RequestInit, status = 200, wake?: string) =>
  Effect.tryPromise(async (signal): Promise<unknown> => {
    const response = await fetch(new URL(path, url), {
      ...init,
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)])
    })

    assert.equal(response.status, status)

    if (wake !== undefined) {
      assert.equal(response.headers.get("x-invoice-wake"), wake)
    }

    return response.json()
  })

test(
  "commits and rolls back invoice plus enqueue, then explicitly drains the packed job",
  Effect.gen(function* () {
    const worker = yield* deploy(stack)
    assert.match(worker.workerId, /^dev:/)
    assert.deepEqual(Object.keys(worker.durableObjectNamespaces), ["InvoiceJobs"])
    assert.ok(worker.url)
    const url = new URL(worker.url)
    assert.equal(url.protocol, "http:")
    assert.ok(url.hostname === "localhost" || url.hostname === "127.0.0.1")
    assert.ok(url.port)
    assert.equal(url.href, `http://${url.hostname}:${url.port}/`)
    url.hostname = "127.0.0.1"
    listener = url

    const invoice = { invoiceId: "sample-invoice", amountCents: 4200 }
    const inspect = (id: string) => request(url, `/inspect?operationId=${id}`)

    const issue = (operationId: string, fault?: "failAfterWrites" | "dropNudge") =>
      request(
        url,
        "/issue",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ operationId, payload: invoice, ...(fault ? { [fault]: true } : {}) })
        },
        fault === "failAfterWrites" ? 409 : 200,
        Match.value(fault).pipe(
          Match.when("failAfterWrites", () => undefined),
          Match.when("dropNudge", () => "unconfirmed"),
          Match.when(undefined, () => "acknowledged"),
          Match.exhaustive
        )
      )

    const drain = () => request(url, "/drain", { method: "POST" })

    const empty = { invoices: [], jobs: [], recordings: [], payloadCount: 0 }
    const initial = yield* inspect("commit")
    assert.deepEqual(initial, empty)
    // Keep the manual drain deterministic and prevent a previous fast alarm
    // from making the schedule registration look as if it woke the object.
    const result = yield* issue("commit", "dropNudge")

    assert.ok(
      typeof result === "object" &&
        result !== null &&
        "jobId" in result &&
        typeof result.jobId === "string" &&
        result.jobId.length > 0
    )

    const { jobId } = result
    assert.deepEqual(result, { _tag: "Inserted", jobId })

    const pending = {
      invoices: [invoice],
      jobs: [{ jobId, state: "Pending" }],
      recordings: [],
      payloadCount: 1
    }

    const committed = yield* inspect("commit")
    assert.deepEqual(committed, pending)
    yield* Effect.logInfo("independent read saw the committed invoice and pending job")

    const rollback = yield* issue("rollback", "failAfterWrites")
    assert.deepEqual(rollback, { _tag: "InjectedRollback" })
    const rolledBack = yield* inspect("rollback")
    assert.deepEqual(rolledBack, { ...empty, payloadCount: 1 })
    const retained = yield* inspect("commit")
    assert.deepEqual(retained, pending)
    yield* Effect.logInfo("independent read confirmed rollback of the invoice, job and payload")

    const drained = yield* drain()
    assert.deepEqual(drained, { _tag: "MoreWork", claimed: 1, recovered: 0 })
    const finalized = yield* inspect("commit")

    assert.deepEqual(finalized, {
      ...pending,
      jobs: [{ jobId, state: "Completed" }],
      recordings: [{ jobId, ...invoice }]
    })

    const idle = yield* drain()
    assert.deepEqual(idle, { _tag: "Idle", claimed: 0, recovered: 0 })
    yield* Effect.logInfo("one bounded drain recorded the invoice and finalized the job")
    const wake = () => request(url, "/tick", { method: "POST" })
    const firstWake = yield* wake()
    assert.deepEqual(firstWake, { claimed: 0, snapshots: [] })

    const readAlarm = request(url, "/alarm").pipe(
      Effect.flatMap(
        Schema.decodeUnknownEffect(
          Schema.Struct({
            next: Schema.Int.pipe(Schema.NullOr),
            snapshots: Schema.Array(
              Schema.Struct({
                jobId: Schema.NonEmptyString,
                label: Schema.String,
                invoiceCount: Schema.Int,
                state: Schema.String,
                finalizedAttempts: Schema.Int,
                stalledCount: Schema.Int,
                lifecycleVersion: Schema.Int,
                leaseExpiresAt: Schema.Int.pipe(Schema.NullOr),
                leased: Schema.Int,
                settled: Schema.Int
              })
            )
          })
        )
      )
    )

    const repair = yield* readAlarm
    const beforeSetup = yield* Clock.currentTimeMillis
    assert.ok(repair.next !== null && repair.next > beforeSetup + 10_000)
    const setup = request(url, "/setup", { method: "POST" })
    const registrations = yield* Effect.all([setup, setup], { concurrency: 2 })
    assert.deepEqual(registrations, [{ registered: true }, { registered: true }])

    const completed = yield* readAlarm.pipe(
      Effect.repeat({
        schedule: Schedule.spaced("100 millis"),
        until: (state) => state.snapshots[0]?.state === "Completed" && state.next !== null
      }),
      Effect.timeout("8 seconds")
    )

    const snapshot = completed.snapshots[0]
    assert.ok(snapshot && snapshot.jobId !== jobId)

    const snapshots = [
      {
        jobId: snapshot.jobId,
        label: "daily",
        invoiceCount: 1,
        state: "Completed",
        finalizedAttempts: 1,
        stalledCount: 0,
        lifecycleVersion: 2,
        leaseExpiresAt: null,
        leased: 0,
        settled: 1
      }
    ]

    assert.deepEqual(completed.snapshots, snapshots)
    const afterWake = yield* Clock.currentTimeMillis
    assert.ok(completed.next !== null && completed.next > afterWake)
    const repeated = yield* wake()
    assert.deepEqual(repeated, { claimed: 0, snapshots })
    yield* Effect.logInfo("native alarm coalesced, drained, rearmed and survived a repeated wake")

    const automatic = yield* issue("automatic").pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.Struct({ jobId: Schema.NonEmptyString })))
    )

    const recorded = yield* inspect("automatic").pipe(
      Effect.flatMap(
        Schema.decodeUnknownEffect(
          Schema.Struct({
            jobs: Schema.Array(Schema.Struct({ jobId: Schema.String, state: Schema.String })),
            recordings: Schema.Array(Schema.Unknown)
          })
        )
      ),
      Effect.repeat({
        schedule: Schedule.spaced("100 millis"),
        until: (state) => state.jobs[0]?.state === "Completed"
      }),
      Effect.timeout("8 seconds")
    )

    assert.deepEqual(recorded.jobs, [{ jobId: automatic.jobId, state: "Completed" }])
    assert.deepEqual(recorded.recordings, [{ jobId: automatic.jobId, ...invoice }])
  }),
  { timeout: 30_000 }
)

afterAll(
  Effect.gen(function* () {
    yield* destroy(stack)
    assert.equal(existsSync(join(".alchemy/state/InvoiceExample", stage)), false)

    if (listener !== undefined) {
      const { hostname, port } = listener

      yield* Effect.tryPromise(async () => {
        const socket = createConnection({
          host: hostname,
          port: Number(port),
          signal: AbortSignal.timeout(2_000)
        })

        try {
          await assert.rejects(once(socket, "connect"), { code: "ECONNREFUSED" })
        } finally {
          socket.destroy()
        }
      })
    }

    yield* Effect.logInfo("destroy removed the local stack and closed the listener")
  }),
  { timeout: 15_000 }
)
