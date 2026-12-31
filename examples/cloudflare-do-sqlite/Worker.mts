import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Client from "@effect/sql-sqlite-do/SqliteClient"
import { eq, sql } from "drizzle-orm"
import * as Db from "drizzle-orm/effect-sqlite-do"
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core"
import { Job, Jobs } from "effect-jobs"
import * as AlchemyJobs from "effect-jobs/alchemy"
import * as Sqlite from "effect-jobs/sqlite"
import * as Array from "effect/Array"
import * as Effect from "effect/Effect"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as Response from "effect/http/HttpServerResponse"
import * as Layer from "effect/Layer"
import * as Match from "effect/Match"
import * as Option from "effect/Option"
import * as Predicate from "effect/Predicate"
import * as Schema from "effect/Schema"

const encode = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))
const Deliver = Job.make("DeliverInvoice", { input: Schema.String, success: Schema.String })
const versions = sqliteTable("versions", { version: integer().primaryKey() })
const invoices = sqliteTable("invoices", { id: text().primaryKey(), run: text().notNull() })
const deliveries = sqliteTable("deliveries", { run: text().primaryKey(), invoice: text().notNull() })

const initialize = Effect.gen(function* () {
  const state = yield* Cloudflare.DurableObjectState
  const db = yield* Db.makeWithDefaults({}).pipe(Effect.provide(Client.layer({ storage: state.raw.storage })))

  yield* db.transaction((tx) =>
    Effect.gen(function* () {
      // oxlint-disable-next-line effect-jobs/no-raw-sql -- Bootstrap the migration ledger before the first schema check.
      yield* tx.run(sql`create table if not exists versions (version integer primary key)`)

      const installed = yield* tx.select().from(versions)

      yield* Effect.gen(function* () {
        // oxlint-disable-next-line effect-jobs/no-raw-sql -- Apply the registered migration statements byte for byte.
        yield* Effect.forEach(Sqlite.migration, (statement) => tx.run(sql.raw(statement)), { discard: true })

        // oxlint-disable-next-line effect-jobs/no-raw-sql -- Install the invoices table with application-owned DDL.
        yield* tx.run(sql`create table invoices (id text primary key, run text not null)`)
        // oxlint-disable-next-line effect-jobs/no-raw-sql -- Install the deliveries table with application-owned DDL.
        yield* tx.run(sql`create table deliveries (run text primary key, invoice text not null)`)
        yield* tx.insert(versions).values({ version: 1 })
      }).pipe(Effect.when(Effect.succeed(installed.length === 0)))
    })
  )

  const handler = Deliver.handle(
    Effect.fnUntraced(function* (invoice) {
      const { id } = yield* Job.Current
      yield* db.insert(deliveries).values({ run: id, invoice }).onConflictDoNothing().pipe(Effect.orDie)

      return `delivered:${invoice}`
    })
  )

  const jobs = yield* AlchemyJobs.durableObject(db, Jobs.worker(handler), { limit: 1 })
  const client = Jobs.client(Deliver).pipe(Layer.provide(jobs.layer))

  const issue = Effect.fnUntraced(function* (id: string) {
    const run = yield* Deliver.submit(id, { key: `invoice:${id}` })
    yield* db.insert(invoices).values({ id, run: run.id }).onConflictDoNothing()

    return run.id
  })

  const inspect = Effect.fnUntraced(function* (id: string) {
    const rows = yield* db.select().from(invoices).where(eq(invoices.id, id))

    return yield* Option.match(Array.head(rows), {
      onNone: () => Effect.succeed(null),
      onSome: (invoice) =>
        Effect.gen(function* () {
          const run = Deliver.run(invoice.run)
          const status = yield* run.status
          const records = yield* db.select().from(deliveries).where(eq(deliveries.invoice, id))

          return {
            run: run.id,
            state: status._tag,
            attempt: status.attempt,
            result: Option.getOrNull(
              yield* run.await.pipe(Effect.when(Effect.succeed(Predicate.isTagged(status, "Succeeded"))))
            ),
            records
          }
        })
    })
  })

  const issueInvoice = (id: string) => Jobs.transaction(issue(id)).pipe(Effect.provide(client), Effect.orDie)

  const inspectInvoice = (id: string) =>
    inspect(id).pipe(Effect.provide(client), Effect.flatMap(encode), Effect.orDie)

  return {
    issue: issueInvoice,
    inspect: inspectInvoice
  }
}).pipe(Effect.provide(Cloudflare.DurableObjectCallbacks), Effect.orDie)

class InvoiceJobs extends Cloudflare.DurableObject<InvoiceJobs>()(
  "InvoiceJobs",
  Effect.succeed(initialize)
) {}

export default Cloudflare.Worker(
  "InvoiceWorker",
  {
    main: import.meta.url,
    compatibility: { date: "2026-10-01" },
    dev: { host: "127.0.0.1", port: 0 }
  },
  Effect.gen(function* () {
    const objects = yield* InvoiceJobs

    const fetch = Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest
      const { pathname } = new URL(request.url, "http://localhost")
      const id = /^\/invoices\/([0-9]{1,12})$/.exec(pathname)?.[1]

      return yield* Match.value({ id, method: request.method }).pipe(
        Match.when({ id: Match.string, method: "POST" }, ({ id }) =>
          objects
            .getByName("billing")
            .issue(id)
            .pipe(Effect.map((body) => Response.text(body)))
        ),
        Match.when({ id: Match.string, method: "GET" }, ({ id }) =>
          objects
            .getByName("billing")
            .inspect(id)
            .pipe(Effect.map((body) => Response.text(body)))
        ),
        Match.orElse(() => Effect.succeed(Response.text("Unknown invoice route", { status: 404 })))
      )
    })

    return {
      fetch
    }
  })
)
