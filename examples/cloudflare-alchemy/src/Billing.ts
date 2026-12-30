import { and, eq } from "drizzle-orm"
import { Job, Jobs, Retry } from "effect-jobs"
import * as Postgres from "effect-jobs/postgres"
import * as Boolean from "effect/Boolean"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { Database } from "./Database.js"
import { AdmissionRejected, DeliverInvoice, type IssueRequest, Receipt } from "./Domain.js"
import { invoices, receipts, tenants } from "./Tables.js"

export type CommitKnowledge = "unconfirmed" | "acknowledged"

const authorized = Effect.fnUntraced(function* (tenantId: string, invoiceId: string) {
  const db = yield* Database

  const matches = yield* db
    .select({ id: invoices.id })
    .from(invoices)
    .innerJoin(tenants, eq(invoices.tenant, tenants.id))
    .where(and(eq(invoices.id, invoiceId), eq(tenants.id, tenantId), eq(tenants.enabled, true)))

  yield* Effect.when(Effect.fail(new AdmissionRejected()), Effect.succeed(matches.length !== 1))
})

const storage = Layer.unwrap(Effect.map(Database, (db) => Postgres.layer(db, { namespace: "billing" })))
export const producer = Jobs.client(DeliverInvoice).pipe(Layer.provide(storage))

export const issue = (tenantId: string, input: IssueRequest, record: (phase: CommitKnowledge) => void) =>
  Jobs.transaction(
    Effect.gen(function* () {
      const db = yield* Database
      yield* authorized(tenantId, input.invoiceId)
      const key = `${tenantId}/${input.requestId}`

      // Keep an application receipt beyond the job's retention window. A lost
      // response can be reconciled by presenting the same authenticated request.
      yield* db.insert(receipts).values({ key, invoiceId: input.invoiceId }).onConflictDoNothing()
      const [stored] = yield* db.select().from(receipts).where(eq(receipts.key, key)).for("update")
      const receipt = yield* Schema.decodeUnknownEffect(Receipt)(stored)

      yield* Effect.when(
        Effect.fail(new AdmissionRejected()),
        Effect.succeed(receipt.invoiceId !== input.invoiceId)
      )

      return yield* Option.match(Option.fromNullishOr(receipt.runId), {
        onSome: (jobId) => Effect.succeed({ jobId }),
        onNone: () =>
          Effect.gen(function* () {
            const updated = yield* db
              .update(invoices)
              .set({ issued: true })
              .where(and(eq(invoices.id, input.invoiceId), eq(invoices.tenant, tenantId)))
              .returning({ id: invoices.id })

            yield* Effect.when(Effect.fail(new AdmissionRejected()), Effect.succeed(updated.length !== 1))

            const run = yield* DeliverInvoice.submit({ tenantId, invoiceId: input.invoiceId }, { key })
            yield* db.update(receipts).set({ runId: run.id }).where(eq(receipts.key, key))

            return { jobId: run.id }
          })
      })
    }).pipe(Effect.tap(() => Effect.sync(() => record("unconfirmed"))))
  ).pipe(Effect.tap(() => Effect.sync(() => record("acknowledged"))))

const send = Effect.fn("Invoice.send")(function* (
  provider: string,
  input: Job.Input<typeof DeliverInvoice>,
  id: string
) {
  const payload = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(input).pipe(
    Effect.mapError(() => new Job.Transient({}))
  )

  const response = yield* Effect.tryPromise({
    try: (signal) =>
      // oxlint-disable-next-line effecttsgo/global-fetch-in-effect -- Workers requires the native response stream for bounded cancellation after manual redirects.
      fetch(provider, {
        method: "POST",
        redirect: "manual",
        headers: { "content-type": "application/json", "idempotency-key": id },
        body: payload,
        signal
      }),
    catch: () => new Job.Transient({})
  })

  yield* Option.match(Option.fromNullishOr(response.body), {
    onNone: () => Effect.void,
    onSome: (body) => Effect.tryPromise(() => body.cancel()).pipe(Effect.timeout("250 millis"), Effect.ignore)
  })

  yield* Effect.when(
    Effect.fail(new Job.Transient({})),
    Effect.succeed(response.status === 429 || response.status >= 500)
  )

  yield* Effect.when(Effect.fail("Rejected" as const), Effect.succeed(!response.ok))
})

export const worker = (provider: string) =>
  Jobs.worker(
    DeliverInvoice.handle(
      Effect.fnUntraced(function* (input) {
        const current = yield* Job.Current

        yield* authorized(input.tenantId, input.invoiceId).pipe(
          Effect.mapError((error) =>
            Boolean.match(error instanceof AdmissionRejected, {
              onTrue: () => "Forbidden" as const,
              onFalse: () => new Job.Transient({})
            })
          )
        )

        yield* current.checkCancellation

        yield* send(provider, input, current.id).pipe(
          Effect.timeoutOrElse({ duration: "2 seconds", orElse: () => Effect.fail(new Job.Transient({})) })
        )
      }),
      {
        queue: "billing",
        retry: Retry.fixed({ attempts: 3, delay: "500 millis" }).pipe(Retry.while(() => false))
      }
    ),
    { capacity: 1 }
  ).pipe(Layer.provide(storage))
