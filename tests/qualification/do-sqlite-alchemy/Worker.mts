import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Client from "@effect/sql-sqlite-do/SqliteClient"
import { makeCallback } from "alchemy/Callback"
import { eq, sql } from "drizzle-orm"
import * as Db from "drizzle-orm/effect-sqlite-do"
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core"
import * as Array from "effect/Array"
import * as Boolean from "effect/Boolean"
import * as Clock from "effect/Clock"
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as Response from "effect/http/HttpServerResponse"
import * as Layer from "effect/Layer"
import * as Match from "effect/Match"
import * as Option from "effect/Option"
import * as Predicate from "effect/Predicate"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import * as Tracer from "effect/Tracer"
import * as AlchemyJobs from "../../../src/Alchemy.ts"
import * as Uuid from "../../../src/core/Uuid.ts"
import { Job, Jobs, Retry } from "../../../src/index.ts"
import * as Sqlite from "../../../src/Sqlite.ts"

const encode = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))
class MissingInvoice extends Data.TaggedError("MissingInvoice")<{ readonly path: string }> {}

const Send = Job.make("Invoice", { input: Schema.Int, success: Schema.String })
const versions = sqliteTable("versions", { version: integer("version").primaryKey() })
const invoices = sqliteTable("invoices", { id: integer("id").primaryKey(), run: text("run").notNull() })

const deliveries = sqliteTable("deliveries", {
  id: integer("id").primaryKey(),
  run: text("run").notNull(),
  attempt: integer("attempt").notNull()
})

const initialize = Effect.gen(function* () {
  const epoch = yield* Uuid.v4
  const state = yield* Cloudflare.DurableObjectState
  const db = yield* Db.makeWithDefaults({}).pipe(Effect.provide(Client.layer({ storage: state.raw.storage })))

  yield* db.transaction((tx) =>
    Effect.gen(function* () {
      // oxlint-disable-next-line effect-jobs/no-raw-sql -- Bootstrap the migration ledger before the first schema check.
      yield* tx.run(sql`create table if not exists versions (version integer primary key)`)

      const versionsInstalled = yield* tx.select().from(versions)

      yield* Effect.gen(function* () {
        // oxlint-disable-next-line effect-jobs/no-raw-sql -- Apply the registered migration statements byte for byte.
        yield* Effect.forEach(Sqlite.migration, (statement) => tx.run(sql.raw(statement)), { discard: true })

        // oxlint-disable-next-line effect-jobs/no-raw-sql -- Install the invoices table with application-owned DDL.
        yield* tx.run(sql`create table invoices (id integer primary key, run text not null)`)

        yield* tx.run(
          // oxlint-disable-next-line effect-jobs/no-raw-sql -- Install the deliveries table with application-owned DDL.
          sql`create table deliveries (id integer primary key, run text not null, attempt integer not null)`
        )

        yield* tx.insert(versions).values({ version: 1 })
      }).pipe(Effect.when(Effect.succeed(versionsInstalled.length === 0)))
    })
  )

  const handler = Send.handle(
    Effect.fnUntraced(function* (id) {
      const current = yield* Job.Current
      yield* current.progress({ completed: 1, total: 2 })

      yield* Effect.fail(new Job.Transient({})).pipe(
        Effect.when(Effect.succeed(id === 2 && current.attempt === 1))
      )

      // Longer than the lease. Renewal must run while the handler sleeps.
      yield* Effect.sleep(800).pipe(Effect.when(Effect.succeed(id === 3)))
      // Consume a whole invocation. The next callback must recover the claim.
      yield* Effect.never.pipe(Effect.when(Effect.succeed(id === 4 && current.attempt === 1)))

      yield* db
        .insert(deliveries)
        .values({ id, run: current.id, attempt: current.attempt })
        .onConflictDoNothing()
        .pipe(Effect.orDie)

      yield* Effect.gen(function* () {
        yield* state.storage.sync()
        yield* state.abort("qualification: reset after a durable side effect")
      }).pipe(Effect.when(Effect.succeed(id === 8 && current.attempt === 1)))

      yield* current.progress({ completed: 2, total: 2 })

      return `sent:${id}`
    }),
    { retry: Retry.fixed({ attempts: 2, delay: 150 }) }
  )

  const sibling = yield* makeCallback("reminder", () =>
    state.storage.put("reminded", true).pipe(Effect.orDie)
  )

  const provider = Layer.effectDiscard(
    Effect.gen(function* () {
      const parent = yield* Effect.serviceOption(Tracer.ParentSpan)

      yield* Effect.die("Provider received a writable library span").pipe(
        Effect.when(
          Effect.succeed(
            Option.exists(
              parent,
              (span) => Predicate.isTagged(span, "Span") && span.name === "Jobs.Alchemy.durableObject"
            )
          )
        )
      )
    })
  )

  const jobs = yield* AlchemyJobs.durableObject(
    db,
    Jobs.worker(handler, { capacity: 1, lease: 500, heartbeat: 100 }).pipe(Layer.provide(provider)),
    { limit: 1, budget: 1_500, cooldown: 60 }
  )

  const services = Layer.merge(Jobs.client(Send), Jobs.Admin.layer).pipe(Layer.provideMerge(jobs.layer))
  const noWake = Jobs.client(Send).pipe(Layer.provide(Sqlite.layer(db)))

  const issue = Effect.fnUntraced(function* (id: number, delay: number = 0, deadline?: number) {
    const run = yield* Send.submit(id, {
      key: `invoice-${id}`,
      delay,
      ...Option.match(Option.fromNullishOr(deadline), {
        onNone: () => ({}),
        onSome: (deadline) => ({ deadline })
      })
    })

    yield* db.insert(invoices).values({ id, run: run.id }).onConflictDoNothing()

    return run.id
  })

  const producer = yield* makeCallback("producer", () =>
    Effect.gen(function* () {
      const before = yield* jobs.pending
      const now = yield* Clock.currentTimeMillis
      yield* Jobs.transaction(issue(10, 200, now + 1_200)).pipe(Effect.provide(services))

      yield* state.storage.put("advance", {
        before,
        requested: yield* jobs.pending,
        actual: yield* state.storage.getAlarm()
      })
    }).pipe(Effect.orDie)
  )

  const snapshot = Effect.gen(function* () {
    const admin = yield* Jobs.Admin
    const rows = yield* admin.runs().pipe(Stream.runCollect)

    const records = yield* Effect.forEach(rows, (row) =>
      Effect.gen(function* () {
        const run = Send.run(row.id)
        const events = yield* admin.events(row.id).pipe(Stream.runCollect)

        return {
          ...row,
          events: Array.map(events, (event) => event.action),
          result: Option.getOrNull(
            yield* run.await.pipe(Effect.when(Effect.succeed(Predicate.isTagged(row, "Succeeded"))))
          )
        }
      })
    )

    return {
      object: state.id.toString(),
      epoch,
      invoices: yield* db.select().from(invoices).orderBy(invoices.id),
      deliveries: yield* db.select().from(deliveries).orderBy(deliveries.id),
      jobs: records,
      alarm: yield* jobs.pending,
      reminder: (yield* state.storage.get<boolean>("reminded")) ?? false
    }
  })

  const command = (path: string) =>
    Match.value(path).pipe(
      Match.when("/rollback", () =>
        Effect.flip(Jobs.transaction(Effect.andThen(issue(7), Effect.fail("rolled back"))))
      ),
      Match.when("/mixed", () =>
        Effect.gen(function* () {
          const other = yield* Db.makeWithDefaults({}).pipe(
            Effect.provide(Client.layer({ storage: state.raw.storage }))
          )

          const foreign = Jobs.client(Send).pipe(Layer.provide(Sqlite.layer(other)))
          const submit = Send.submit(7).pipe(Effect.provide(foreign))
          const failure = yield* Effect.flip(Jobs.transaction(Effect.ignore(submit)))

          return failure._tag
        })
      ),
      Match.when("/interrupt", () =>
        Effect.gen(function* () {
          const exit = yield* Jobs.transaction(Effect.andThen(issue(7), Effect.interrupt)).pipe(Effect.exit)

          return Exit.isFailure(exit)
        })
      ),
      Match.when("/abort", () =>
        Jobs.transaction(Effect.andThen(issue(7), state.abort("qualification: reset before commit")))
      ),
      Match.when("/savepoint", () =>
        Jobs.transaction(
          Effect.gen(function* () {
            const id = yield* issue(1, 60_000)
            const nested = Jobs.transaction(Effect.andThen(issue(7), Effect.fail("savepoint")))
            const failure = yield* Effect.flip(nested)

            return { id, failure }
          })
        )
      ),
      Match.when("/conflict", () =>
        Effect.gen(function* () {
          const failure = yield* Effect.flip(
            Jobs.transaction(
              Effect.gen(function* () {
                yield* issue(7)
                yield* Send.submit(100, { key: "invoice-1" }).pipe(Effect.ignore)
              })
            )
          )

          return failure._tag
        })
      ),
      Match.when("/batch", () =>
        Effect.gen(function* () {
          yield* sibling.schedule("independent", { after: 300, payload: null })

          return yield* Jobs.transaction(Effect.forEach([2, 3, 4], (id) => issue(id, 250)))
        })
      ),
      Match.whenOr("/cancel", "/cancel-later", () =>
        Effect.gen(function* () {
          const rows = yield* db
            .select()
            .from(invoices)
            .where(eq(invoices.id, Boolean.match(path === "/cancel", { onTrue: () => 1, onFalse: () => 6 })))

          const admin = yield* Jobs.Admin

          const row = yield* Effect.fromNullishOr(rows[0]).pipe(
            Effect.mapError(() => new MissingInvoice({ path }))
          )

          return yield* admin.cancel(row.run, {
            key: path,
            actor: "on-call",
            reason: "withdrawn"
          })
        })
      ),
      Match.when("/missed", () => Jobs.transaction(issue(5)).pipe(Effect.provide(noWake))),
      Match.when("/repair", () => jobs.repair),
      Match.when("/diagnostics", () =>
        Effect.flatMap(Jobs.Admin, (admin) => admin.diagnostics({ supported: [Send] }))
      ),
      Match.when("/history", () => Effect.flatMap(Jobs.Admin, (admin) => Stream.runCollect(admin.history()))),
      Match.when("/reset", () =>
        Effect.andThen(state.storage.put("resetEpoch", epoch), Jobs.transaction(issue(8, 100)))
      ),
      Match.when("/recovery", () =>
        Effect.gen(function* () {
          // Wait for the new instance before testing the prearmed retry.
          const previous = yield* state.storage.get("resetEpoch")

          return Option.getOrNull(
            yield* Effect.gen(function* () {
              const before = yield* state.storage.getAlarm()
              yield* Jobs.transaction(Send.submit(11, { key: "past", at: 1 }))

              return { before, after: yield* state.storage.getAlarm(), requested: yield* jobs.pending }
            }).pipe(Effect.when(Effect.succeed(previous !== epoch)))
          )
        })
      ),
      Match.when("/produce", () =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis
          yield* Jobs.transaction(issue(9, 900, now + 1_600))
          yield* producer.schedule("earlier", { after: 50, progress: Number.MAX_SAFE_INTEGER, payload: null })

          return yield* jobs.pending
        })
      ),
      Match.when("/advance", () => Effect.map(state.storage.get("advance"), (value) => value ?? null)),
      Match.when("/earlier", () =>
        Effect.gen(function* () {
          const before = yield* jobs.pending
          const now = yield* Clock.currentTimeMillis
          const id = yield* Jobs.transaction(issue(6, 30_000))

          return { id, before, now, after: yield* jobs.pending }
        })
      ),
      Match.orElse(() => snapshot)
    )

  const request = (path: string) =>
    command(path).pipe(Effect.provide(services), Effect.flatMap(encode), Effect.orDie)

  return {
    request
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
      const req = yield* HttpServerRequest.HttpServerRequest
      const url = new URL(req.url, "http://localhost")
      const tenant = objects.getByName(url.searchParams.get("tenant") ?? "first")

      return Response.text(
        yield* tenant.request(url.pathname).pipe(
          Effect.catchCauseIf(
            () => url.pathname === "/abort",
            () => encode("reset").pipe(Effect.orDie)
          )
        )
      )
    })

    return {
      fetch
    }
  })
)
