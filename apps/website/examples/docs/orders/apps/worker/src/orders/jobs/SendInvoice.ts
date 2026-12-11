import { Effect, Layer, Match } from "effect"
import { eq } from "drizzle-orm"
import * as Group from "effect-jobs/JobGroup"
import * as FailureCode from "effect-jobs/FailureCode"
import { JobFailures } from "effect-jobs/JobFailure"
import { Database } from "#database/Database"
import { invoices } from "#database/schema"
import { OrderJobs } from "#orders/contracts/jobs"
import { InvoiceDeliveryJobs } from "#orders/contracts/invoice-delivery"
import { TransactionalEmails } from "#worker/orders/TransactionalEmails"
import { EmailCodes } from "#worker/orders/jobs/EmailCodes"
import { classifyInvoiceQueryFailure } from "#worker/orders/jobs/InvoiceQueryFailure"

const Codes = FailureCode.define({
  missing: "invoice_missing",
  read: "invoice_read_failed",
  rejected: "invoice_read_rejected"
})

// #region handler
const sendInvoice = Effect.fn("Orders.sendInvoice")(function* (input: {
  readonly payload: { readonly invoiceId: string; readonly recipient?: string }
  readonly context: { readonly jobId: string }
}) {
  const db = yield* Database
  const emails = yield* TransactionalEmails

  const [invoice] = yield* db
    .select()
    .from(invoices)
    .where(eq(invoices.invoiceId, input.payload.invoiceId))
    .limit(1)
    .pipe(
      Effect.mapError((error) =>
        classifyInvoiceQueryFailure(error.cause) === "transient"
          ? JobFailures.Retry({ code: Codes.read })
          : JobFailures.Isolate({ code: Codes.rejected })
      )
    )

  if (!invoice) {
    return yield* Effect.fail(JobFailures.Isolate({ code: Codes.missing }))
  }

  yield* emails
    .send({
      deliveryKey: input.context.jobId,
      subject: "Synthetic order invoice",
      body: invoice.document,
      recipient: input.payload.recipient
    })
    .pipe(
      Effect.mapError((error) =>
        Match.value(error).pipe(
          Match.tagsExhaustive({
            EmailBusy: () => JobFailures.Retry({ code: EmailCodes.busy }),
            EmailUncertain: JobFailures.OutcomeUnknown
          })
        )
      )
    )
})

export const InvoiceDeliveryHandlerLayer = Layer.unwrap(
  Effect.map(OrderJobs, (jobs) =>
    Group.handlers(jobs.DeliveryJobs, (handlers) =>
      handlers.handle("delivery", sendInvoice)
    )
  )
)
// #endregion handler

export const RecipientDeliveryHandlerLayer = Layer.unwrap(
  Effect.map(InvoiceDeliveryJobs, (jobs) =>
    Group.handlers(jobs.RecipientDeliveryJobs, (handlers) =>
      handlers.handle("delivery", sendInvoice)
    )
  )
)
