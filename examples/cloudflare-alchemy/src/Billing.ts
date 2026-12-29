import { and, eq } from "drizzle-orm"
import { Effect, Layer, Schema } from "effect"
import { Job, Jobs, Retry } from "effect-jobs"
import * as Postgres from "effect-jobs/postgres"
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

  if (matches.length !== 1) {
    return yield* new AdmissionRejected()
  }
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

      if (receipt.invoiceId !== input.invoiceId) {
        return yield* new AdmissionRejected()
      }

      if (receipt.runId !== null) {
        return { jobId: receipt.runId }
      }

      const updated = yield* db
        .update(invoices)
        .set({ issued: true })
        .where(and(eq(invoices.id, input.invoiceId), eq(invoices.tenant, tenantId)))
        .returning({ id: invoices.id })

      if (updated.length !== 1) {
        return yield* new AdmissionRejected()
      }

      const run = yield* DeliverInvoice.submit({ tenantId, invoiceId: input.invoiceId }, { key })
      yield* db.update(receipts).set({ runId: run.id }).where(eq(receipts.key, key))

      return { jobId: run.id }
    }).pipe(Effect.tap(() => Effect.sync(() => record("unconfirmed"))))
  ).pipe(Effect.tap(() => Effect.sync(() => record("acknowledged"))))

const send = Effect.fn("Invoice.send")(function* (
  provider: string,
  input: Job.Input<typeof DeliverInvoice>,
  id: string
) {
  const response = yield* Effect.tryPromise({
    try: (signal) =>
      fetch(provider, {
        method: "POST",
        redirect: "manual",
        headers: { "content-type": "application/json", "idempotency-key": id },
        body: JSON.stringify(input),
        signal
      }),
    catch: () => new Job.Transient({})
  })

  if (response.body) {
    const body = response.body
    yield* Effect.tryPromise(() => body.cancel()).pipe(Effect.timeout("250 millis"), Effect.ignore)
  }

  if (response.status === 429 || response.status >= 500) {
    return yield* new Job.Transient({})
  }

  if (!response.ok) {
    return yield* Effect.fail("Rejected" as const)
  }
})

export const worker = (provider: string) =>
  Jobs.worker(
    DeliverInvoice.handle(
      Effect.fnUntraced(function* (input) {
        const current = yield* Job.Current

        yield* authorized(input.tenantId, input.invoiceId).pipe(
          Effect.mapError((error) =>
            error instanceof AdmissionRejected ? ("Forbidden" as const) : new Job.Transient({})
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
