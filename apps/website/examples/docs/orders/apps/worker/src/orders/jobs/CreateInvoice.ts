// Native SQL APIs are intentionally pinned to Effect 4.1.3 by this checked example.
// @effect-diagnostics unstableApiUsage:off
import { Effect, Layer, Match } from "effect"
import * as PgClient from "@effect/sql-pg/PgClient"
import { eq } from "drizzle-orm"
import * as Group from "effect-jobs/JobGroup"
import * as FailureCode from "effect-jobs/FailureCode"
import { JobFailures } from "effect-jobs/JobFailure"
import { Database } from "#database/Database"
import { invoices, orders } from "#database/schema"
import { OrderJobs } from "#orders/contracts/jobs"

import { WorkerDefinitions } from "#worker/orders/Definitions"
import { classifyInvoiceQueryFailure } from "#worker/orders/jobs/InvoiceQueryFailure"

const Codes = FailureCode.define({
  missing: "invoice_order_missing",
  conflict: "invoice_handoff_conflict",
  rejected: "invoice_handoff_rejected"
})

// #region handoff
export const createInvoice = (orderId: string) =>
  Effect.gen(function* () {
    const { InvoiceCreated } = yield* WorkerDefinitions
    const db = yield* Database
    const pg = yield* PgClient.PgClient

    return yield* pg.withTransaction(
      Effect.gen(function* () {
        const [order] = yield* db
          .select()
          .from(orders)
          .where(eq(orders.orderId, orderId))
          .limit(1)

        if (!order || !order.invoiceRequested) {
          return yield* Effect.fail(JobFailures.Isolate({ code: Codes.missing }))
        }

        // One synthetic invoice per order. Neither ID changes on a handler retry.
        const invoiceId = order.orderId

        // The delivery becomes visible only when its invoice commits with it.
        const delivery = yield* InvoiceCreated.enqueue({
          slot: "send-invoice",
          operationId: order.orderId,
          payload: { invoiceId }
        })

        // Persist the synthetic invoice and its stable delivery reference together.
        yield* db
          .insert(invoices)
          .values({
            invoiceId,
            orderId: order.orderId,
            document: `SYNTHETIC PDF STAND-IN: ${order.sku} x ${order.quantity}. Not a fiscal invoice.`,
            deliveryJobId: delivery.jobId
          })
          .onConflictDoNothing({ target: invoices.orderId })

        return delivery
      })
    )
  })
// #endregion handoff

export const InvoiceHandlerLayer = Layer.unwrap(
  Effect.map(OrderJobs, (jobs) =>
    Group.handlers(jobs.InvoiceJobs, (handlers) =>
      handlers.handle(
        "invoice",
        Effect.fn("Orders.createInvoice")(function* (input) {
          // SQL control/commit failures are conservatively uncertain, never safe-retried.
          yield* createInvoice(input.payload.orderId).pipe(
            Effect.mapError((error) =>
              Match.value(error).pipe(
                Match.tagsExhaustive({
                  // Only body queries carry Drizzle's wrapper. Native control or
                  // cleanup failures must never be treated as that body rejection.
                  EffectDrizzleQueryError: (failure) =>
                    classifyInvoiceQueryFailure(failure.cause) === "permanent"
                      ? JobFailures.Isolate({ code: Codes.rejected })
                      : JobFailures.OutcomeUnknown(),
                  JobsTransactionClosed: JobFailures.OutcomeUnknown,
                  InvalidOperationId: () => JobFailures.Isolate({ code: Codes.conflict }),
                  JobPolicyIncompatible: () =>
                    JobFailures.Isolate({ code: Codes.conflict }),
                  InvalidJobInput: () => JobFailures.Isolate({ code: Codes.conflict }),
                  JobPayloadCodecError: () =>
                    JobFailures.Isolate({ code: Codes.conflict }),
                  SqlError: JobFailures.OutcomeUnknown,
                  JobPersistenceError: JobFailures.OutcomeUnknown,
                  JobIntegrityConflict: () =>
                    JobFailures.Isolate({ code: Codes.conflict }),
                  Isolate: (failure) => failure
                })
              )
            )
          )
        })
      )
    )
  )
)
