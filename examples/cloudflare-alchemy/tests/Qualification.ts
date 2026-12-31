import { randomUUID } from "node:crypto"
import { existsSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { assert } from "chai"
import { eq, sql } from "drizzle-orm"
import { text, pgTable } from "drizzle-orm/pg-core"
import * as Pg from "drizzle-orm/postgres/effect"
import { Jobs } from "effect-jobs"
import * as Postgres from "effect-jobs/postgres"
import * as Array from "effect/Array"
import * as Boolean from "effect/Boolean"
import * as Config from "effect/Config"
import * as Effect from "effect/Effect"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as Layer from "effect/Layer"
import * as Number from "effect/Number"
import * as Record from "effect/Record"
import * as Redacted from "effect/Redacted"
import * as Ref from "effect/Ref"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import * as String from "effect/String"
import { DeliverInvoice } from "../src/Domain.ts"
import { handleIssue } from "../src/Issue.ts"
import { invoices, receipts, tenants } from "../src/Tables.ts"

const loadQualification = Effect.gen(function* () {
  assert.strictEqual(yield* Config.String("ALCHEMY_TEST_DEV"), "true")
  assert.strictEqual(yield* Config.String("ALCHEMY_TELEMETRY_DISABLED"), "1")
  assert.strictEqual(yield* Config.String("HOME"), join(process.cwd(), "home"))
  assert.ok(!existsSync(".env") && !existsSync(".alchemy/state"))
  const database = yield* Config.String("EXAMPLE_DATABASE_URL")
  assert.ok(database && new URL(database).hostname === "127.0.0.1")
  const client = Pg.DrizzlePostgresClient.layer({ url: Redacted.make(database) })
  const Test = yield* Effect.promise(() => import("@alchemy.run/test/Alchemy"))
  assert.strictEqual(Test.resolveDev({}), true)
  const { default: stack } = yield* Effect.promise(() => import("../alchemy.run.ts"))

  const [Alchemy, Cloudflare] = yield* Effect.all(
    [Effect.promise(() => import("alchemy")), Effect.promise(() => import("@alchemy.run/cloudflare"))],
    { concurrency: 2 }
  )

  return { client, Test, stack, Alchemy, Cloudflare }
})

// oxlint-disable-next-line effect-jobs/no-run-effect -- Run the module loader before Alchemy registers tests.
const loaded = Effect.runPromise(loadQualification)

// oxlint-disable-next-line effect-jobs/no-await -- Alchemy discovers registered tests when this module finishes loading.
const { client, Test, stack, Alchemy, Cloudflare } = await loaded

const { test, deploy, destroy, afterAll } = Test.make({
  providers: Cloudflare.providers(),
  state: Alchemy.localState(),
  stage: "qualification"
})

const setup = Effect.gen(function* () {
  const db = yield* Pg.makeWithDefaults()

  yield* db.transaction((tx) =>
    Effect.gen(function* () {
      // oxlint-disable-next-line effect-jobs/no-raw-sql -- Apply the registered migration statements byte for byte.
      yield* Effect.forEach(Postgres.migration, (statement) => tx.execute(sql.raw(statement)), {
        discard: true
      })

      // oxlint-disable-next-line effect-jobs/no-raw-sql -- Install the tenants table with application-owned DDL.
      yield* tx.execute(sql`create table tenants(id text primary key, enabled boolean not null)`)

      yield* tx.execute(
        // oxlint-disable-next-line effect-jobs/no-raw-sql -- Install the invoices table with application-owned DDL.
        sql`create table invoices(id text primary key, tenant text not null references tenants, issued boolean not null)`
      )

      // Fail on the application write *after* submission to check joined rollback.
      // oxlint-disable-next-line effect-jobs/no-raw-sql -- Install the receipts table with application-owned DDL.
      yield* tx.execute(sql`create table receipts(
      key text primary key, invoice_id text not null references invoices,
      run_id text check (invoice_id <> 'rejected' or run_id is null))`)

      yield* tx.insert(tenants).values([
        { id: "tenant-a", enabled: true },
        { id: "tenant-b", enabled: true }
      ])

      yield* tx.insert(invoices).values(
        Array.map(["invoice-a", "invoice-b", "rejected", "redirect-303", "redirect-307", "missed"], (id) => ({
          id,
          tenant: Boolean.match(id === "invoice-b", { onTrue: () => "tenant-b", onFalse: () => "tenant-a" }),
          issued: false
        }))
      )
    })
  )
})

const encode = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))
const response = Schema.fromJsonString(Schema.Struct({ jobId: Schema.String.check(Schema.isUUID(4)) }))
const sessions = pgTable("pg_stat_activity", { name: text("application_name") })

test(
  "refuses a write without repair and keeps an acknowledged write after a lost wake",
  Effect.gen(function* () {
    const armed = yield* Ref.make(false)
    const issued = yield* Ref.make(0)
    const nudged = yield* Ref.make(0)
    const counts = Effect.all([Ref.get(issued), Ref.get(nudged)])

    const handler = handleIssue(
      () => {
        const prearm = () =>
          Ref.get(armed).pipe(
            Effect.filterOrFail(
              (value) => value,
              () => "unavailable"
            ),
            Effect.asVoid
          )

        const wake = () => Effect.andThen(Ref.update(nudged, Number.increment), Effect.fail("lost"))

        return {
          prearm,
          wake
        }
      },
      (_, __, record) =>
        Effect.gen(function* () {
          yield* Ref.update(issued, Number.increment)
          record("acknowledged")

          return { jobId: yield* Effect.sync(randomUUID) }
        })
    )

    const invoke = Effect.gen(function* () {
      const body = yield* encode({ requestId: "lost", invoiceId: "invoice-a" })

      return yield* handler.pipe(
        Effect.provideService(
          HttpServerRequest.HttpServerRequest,
          HttpServerRequest.fromWeb(
            new Request("http://localhost/issue", {
              method: "POST",
              headers: { authorization: "Bearer development-alice", "content-type": "application/json" },
              body
            })
          )
        )
      )
    })

    assert.strictEqual((yield* invoke).status, 503)
    assert.deepEqual(yield* counts, [0, 0])
    yield* Ref.set(armed, true)
    assert.strictEqual((yield* invoke).status, 202)
    assert.deepEqual(yield* counts, [1, 1])
  })
)

test(
  "runs the packaged client and coordinator through Alchemy Hyperdrive and a disposable PostgreSQL origin",
  Effect.gen(function* () {
    const deployed = yield* deploy(stack)
    assert.match(deployed.workerId, /^dev:/)
    assert.deepEqual(Record.keys(deployed.namespaces), ["BillingCoordinator"])
    assert.ok(deployed.url)
    const url = new URL(deployed.url)
    assert.ok(url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname))
    const endpoint = new URL(`http://127.0.0.1:${url.port}/issue`)

    const issue = (input: unknown, status: number, user = "alice") =>
      Effect.gen(function* () {
        const payload = yield* encode(input)

        const result = yield* Effect.tryPromise((signal) =>
          // oxlint-disable-next-line effecttsgo/global-fetch-in-effect -- Exercise native redirect rejection with one abort deadline through body consumption.
          fetch(endpoint, {
            method: "POST",
            redirect: "error",
            signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]),
            headers: { authorization: `Bearer development-${user}`, "content-type": "application/json" },
            body: payload
          })
        )

        const body = yield* Effect.tryPromise(() => result.text())
        yield* Effect.try(() => assert.strictEqual(result.status, status, body))

        return yield* Boolean.match(result.status === 202, {
          onTrue: () => Schema.decodeEffect(response)(body).pipe(Effect.map((value) => value.jobId)),
          onFalse: () => Effect.succeed("")
        })
      })

    const probe = Effect.gen(function* () {
      const db = yield* Pg.makeWithDefaults()
      // oxlint-disable-next-line effect-jobs/no-raw-sql -- Probe the connection before any tables exist.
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
        assert.strictEqual(new Set(ids).size, 1)
        yield* issue({ ...alice, invoiceId: "redirect-303" }, 403)
        const bob = yield* issue({ ...alice, invoiceId: "invoice-b" }, 202, "bob")
        assert.notStrictEqual(ids[0], bob)

        yield* Effect.forEach(
          ["redirect-303", "redirect-307"],
          (invoiceId) => issue({ invoiceId, requestId: invoiceId }, 202),
          { discard: true }
        )

        const [id] = ids
        assert(id, "Expected a committed invoice run")
        const first = DeliverInvoice.run(id)
        yield* first.await.pipe(Effect.timeout("12 seconds"))
        assert.strictEqual((yield* first.status).attempt, 2)
        yield* DeliverInvoice.run(bob).await.pipe(Effect.timeout("12 seconds"))
        const rows = yield* db.select().from(receipts)
        assert.strictEqual(rows.length, 4)

        yield* Effect.forEach(
          Array.filter(rows, (row) => String.startsWith(row.invoiceId, "redirect-")),
          (row) =>
            Effect.gen(function* () {
              assert(row.runId, "Expected a committed redirect run")
              const run = DeliverInvoice.run(row.runId)
              assert.strictEqual(yield* Effect.flip(run.await.pipe(Effect.timeout("10 seconds"))), "Rejected")
              assert.strictEqual((yield* run.status).attempt, 1)
            }),
          { discard: true }
        )

        // No Worker request and no notification. The recurring callback must
        // see work submitted through a different process after the queue idles.
        const missed = yield* Jobs.transaction(
          DeliverInvoice.submit(
            { tenantId: "tenant-a", invoiceId: "missed" },
            { key: "outside-worker", delay: 500 }
          )
        )

        yield* missed.await.pipe(Effect.timeout("12 seconds"))
        assert.strictEqual((yield* missed.status).attempt, 1)

        const denied = yield* Jobs.transaction(
          DeliverInvoice.submit({ tenantId: "tenant-a", invoiceId: "invoice-b" })
        )

        assert.strictEqual(yield* Effect.flip(denied.await.pipe(Effect.timeout("12 seconds"))), "Forbidden")
        assert.strictEqual((yield* denied.status).attempt, 1)
        assert.strictEqual((yield* Stream.runCollect(admin.runs())).length, 6)
        assert.strictEqual(yield* issue(alice, 202), first.id)

        // The independent recipient must observe the exact IDs from durable receipts.
        writeFileSync(
          "expected.json",
          yield* encode([...Array.map(rows, (row) => [row.runId, row.invoiceId]), [missed.id, "missed"]])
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
