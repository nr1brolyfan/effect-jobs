import assert from "node:assert/strict"
import { existsSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { eq, sql } from "drizzle-orm"
import { text, pgTable } from "drizzle-orm/pg-core"
import * as Pg from "drizzle-orm/postgres/effect"
import { Effect, Layer, Redacted, Schedule, Schema, Stream } from "effect"
import { Jobs } from "effect-jobs"
import * as Postgres from "effect-jobs/postgres"
import { HttpServerRequest } from "effect/http"
import { DeliverInvoice } from "../src/Domain.js"
import { handleIssue } from "../src/Issue.js"
import { invoices, receipts, tenants } from "../src/Tables.js"

assert.equal(process.env["ALCHEMY_TEST_DEV"], "true")
assert.equal(process.env["ALCHEMY_TELEMETRY_DISABLED"], "1")
assert.equal(process.env["HOME"], join(process.cwd(), "home"))
assert.ok(!existsSync(".env") && !existsSync(".alchemy/state"))
const database = process.env["EXAMPLE_DATABASE_URL"]
assert.ok(database && new URL(database).hostname === "127.0.0.1")
const client = Pg.DrizzlePostgresClient.layer({ url: Redacted.make(database) })
const Test = await import("@alchemy.run/test/Alchemy")
assert.equal(Test.resolveDev({}), true)
const { default: stack } = await import("../alchemy.run.js")
const [Alchemy, Cloudflare] = await Promise.all([import("alchemy"), import("@alchemy.run/cloudflare")])

const { test, deploy, destroy, afterAll } = Test.make({
  providers: Cloudflare.providers(),
  state: Alchemy.localState(),
  stage: "qualification"
})

const setup = Effect.gen(function* () {
  const db = yield* Pg.makeWithDefaults()

  yield* db.transaction((tx) =>
    Effect.gen(function* () {
      for (const statement of Postgres.migration) {
        yield* tx.execute(sql.raw(statement))
      }

      yield* tx.execute(sql`create table tenants(id text primary key, enabled boolean not null)`)

      yield* tx.execute(
        sql`create table invoices(id text primary key, tenant text not null references tenants, issued boolean not null)`
      )

      // Fail on the application write *after* submission to check joined rollback.
      yield* tx.execute(sql`create table receipts(
      key text primary key, invoice_id text not null references invoices,
      run_id text check (invoice_id <> 'rejected' or run_id is null))`)

      yield* tx.insert(tenants).values([
        { id: "tenant-a", enabled: true },
        { id: "tenant-b", enabled: true }
      ])

      yield* tx.insert(invoices).values(
        ["invoice-a", "invoice-b", "rejected", "redirect-303", "redirect-307", "missed"].map((id) => ({
          id,
          tenant: id === "invoice-b" ? "tenant-b" : "tenant-a",
          issued: false
        }))
      )
    })
  )
})

const response = Schema.fromJsonString(Schema.Struct({ jobId: Schema.String.check(Schema.isUUID(4)) }))
const sessions = pgTable("pg_stat_activity", { name: text("application_name") })

test(
  "refuses a write without repair and keeps an acknowledged write after a lost wake",
  Effect.gen(function* () {
    let armed = false
    let issued = 0
    let nudged = 0

    const handler = handleIssue(
      () => ({
        prearm: () => (armed ? Effect.void : Effect.fail("unavailable")),
        wake: () =>
          Effect.suspend(() => {
            nudged++

            return Effect.fail("lost")
          })
      }),
      (_, __, record) =>
        Effect.sync(() => {
          issued++
          record("acknowledged")

          return { jobId: crypto.randomUUID() }
        })
    )

    const invoke = () =>
      handler.pipe(
        Effect.provideService(
          HttpServerRequest.HttpServerRequest,
          HttpServerRequest.fromWeb(
            new Request("http://localhost/issue", {
              method: "POST",
              headers: { authorization: "Bearer development-alice", "content-type": "application/json" },
              body: JSON.stringify({ requestId: "lost", invoiceId: "invoice-a" })
            })
          )
        )
      )

    assert.equal((yield* invoke()).status, 503)
    assert.deepEqual([issued, nudged], [0, 0])
    armed = true
    assert.equal((yield* invoke()).status, 202)
    assert.deepEqual([issued, nudged], [1, 1])
  })
)

test(
  "runs the packaged client and coordinator through Alchemy Hyperdrive and a disposable PostgreSQL origin",
  Effect.gen(function* () {
    const deployed = yield* deploy(stack)
    assert.match(deployed.workerId, /^dev:/)
    assert.deepEqual(Object.keys(deployed.namespaces), ["BillingCoordinator"])
    assert.ok(deployed.url)
    const url = new URL(deployed.url)
    assert.ok(url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname))
    url.hostname = "127.0.0.1"
    const endpoint = new URL("/issue", url)

    const issue = (input: unknown, status: number, user = "alice") =>
      Effect.tryPromise(async (signal) => {
        const result = await fetch(endpoint, {
          method: "POST",
          redirect: "error",
          signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]),
          headers: { authorization: `Bearer development-${user}`, "content-type": "application/json" },
          body: JSON.stringify(input)
        })

        const body = await result.text()
        assert.equal(result.status, status, body)

        return result.status === 202 ? Schema.decodeSync(response)(body).jobId : ""
      })

    const probe = Effect.gen(function* () {
      const db = yield* Pg.makeWithDefaults()
      yield* db.execute(sql`select 1`)
    })

    yield* probe.pipe(Effect.provide(client), Effect.retry({ times: 40, schedule: Schedule.spaced(250) }))
    yield* setup.pipe(Effect.provide(client))

    const verify = Effect.gen(function* () {
      const db = yield* Pg.makeWithDefaults()

      const jobs = Layer.merge(Jobs.client(DeliverInvoice), Jobs.Admin.layer).pipe(
        Layer.provide(Postgres.layer(db, { namespace: "billing" }))
      )

      const alice = { invoiceId: "invoice-a", requestId: "send" }

      yield* Effect.gen(function* () {
        const admin = yield* Jobs.Admin
        yield* issue(alice, 403, "unknown")
        yield* issue({ ...alice, tenantId: "tenant-b" }, 400)
        yield* issue({ ...alice, invoiceId: "invoice-b" }, 403)
        yield* issue({ ...alice, invoiceId: "rejected" }, 503)
        assert.deepEqual(yield* db.select().from(receipts), [])
        assert.deepEqual(yield* db.select().from(invoices).where(eq(invoices.issued, true)), [])
        assert.deepEqual(yield* Stream.runCollect(admin.runs()), [])

        const ids = yield* Effect.forEach([0, 1, 2], () => issue(alice, 202), { concurrency: 3 })
        assert.equal(new Set(ids).size, 1)
        yield* issue({ ...alice, invoiceId: "redirect-303" }, 403)
        const bob = yield* issue({ ...alice, invoiceId: "invoice-b" }, 202, "bob")
        assert.notEqual(ids[0], bob)

        for (const invoiceId of ["redirect-303", "redirect-307"]) {
          yield* issue({ invoiceId, requestId: invoiceId }, 202)
        }

        const [id] = ids
        assert(id, "Expected a committed invoice run")
        const first = DeliverInvoice.run(id)
        yield* first.await.pipe(Effect.timeout("12 seconds"))
        assert.equal((yield* first.status).attempt, 2)
        yield* DeliverInvoice.run(bob).await.pipe(Effect.timeout("12 seconds"))
        const rows = yield* db.select().from(receipts)
        assert.equal(rows.length, 4)

        for (const row of rows.filter((row) => row.invoiceId.startsWith("redirect-"))) {
          assert(row.runId, "Expected a committed redirect run")
          const run = DeliverInvoice.run(row.runId)
          assert.equal(yield* Effect.flip(run.await.pipe(Effect.timeout("10 seconds"))), "Rejected")
          assert.equal((yield* run.status).attempt, 1)
        }

        // No Worker request and no notification. The recurring callback must
        // see work submitted through a different process after the queue idles.
        const missed = yield* Jobs.transaction(
          DeliverInvoice.submit(
            { tenantId: "tenant-a", invoiceId: "missed" },
            { key: "outside-worker", delay: 500 }
          )
        )

        yield* missed.await.pipe(Effect.timeout("12 seconds"))
        assert.equal((yield* missed.status).attempt, 1)

        const denied = yield* Jobs.transaction(
          DeliverInvoice.submit({ tenantId: "tenant-a", invoiceId: "invoice-b" })
        )

        assert.equal(yield* Effect.flip(denied.await.pipe(Effect.timeout("12 seconds"))), "Forbidden")
        assert.equal((yield* denied.status).attempt, 1)
        assert.equal((yield* Stream.runCollect(admin.runs())).length, 6)
        assert.equal(yield* issue(alice, 202), first.id)

        // The independent recipient must observe the exact IDs from durable receipts.
        writeFileSync(
          "expected.json",
          JSON.stringify([...rows.map((row) => [row.runId, row.invoiceId]), [missed.id, "missed"]])
        )

        const idle = db
          .select()
          .from(sessions)
          .where(eq(sessions.name, "billing-worker"))
          .pipe(
            Effect.filterOrFail(
              (rows) => rows.length === 0,
              () => "open Worker session"
            )
          )

        yield* idle.pipe(Effect.retry({ times: 30, schedule: Schedule.spaced(100) }))
      }).pipe(Effect.provide(jobs))
    })

    yield* verify.pipe(Effect.provide(client))
  }),
  { timeout: 50_000 }
)

afterAll(
  Effect.gen(function* () {
    yield* destroy(stack)
    assert.ok(!existsSync(".alchemy/state/JobsExample/qualification"))
  }),
  { timeout: 15_000 }
)
