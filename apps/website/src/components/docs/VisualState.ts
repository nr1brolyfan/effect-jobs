import * as Boolean from "effect/Boolean"
import * as Match from "effect/Match"
import * as String from "effect/String"
import { required } from "../illustrations/Required.ts"

export type Variant = "overview" | "transaction" | "handoff"
export type Outcome = "commit" | "rollback"
export const maximum = (variant: Variant): 6 | 4 | 5 =>
  ({ overview: 6, transaction: 4, handoff: 5 } as const)[variant]

type Presentation = {
  labels: Record<string, string>
  nodes: Record<string, boolean>
  result: string
  dim: boolean
}

export const presentation = (variant: Variant, step: number, mode: Outcome): Presentation => {
  const label = (...values: string[]) => required(values[step], "progress label")

  return Match.value(variant).pipe(
    Match.when("overview", () => ({
      labels: {
        response: label(
          "Ready to order",
          "Waiting for API",
          "Waiting for API",
          "201 Created",
          "201 Created",
          "201 Created",
          "201 Created"
        ),
        apiState: label(
          "Waiting",
          "Saving order",
          "Committed",
          "Responded",
          "Responded",
          "Responded",
          "Responded"
        ),
        order: Boolean.match(step >= 2, { onTrue: () => "#041", onFalse: () => "—" }),
        orderState: Boolean.match(step >= 2, { onTrue: () => "✓", onFalse: () => "" }),
        jobState: label("—", "—", "Queued", "Queued", "Running", "Running", "Succeeded"),
        workerState: label("Waiting", "Waiting", "Waiting", "Waiting", "Sending…", "Finalizing", "Done"),
        emailState: Boolean.match(step >= 5, { onTrue: () => "Sent", onFalse: () => "—" }),
        progress: label(
          "Ready",
          "Customer submits the order",
          "Order + job committed",
          "Order accepted",
          "Worker claims the job",
          "Confirmation sent",
          "Job completed"
        )
      },
      nodes: {
        client: step >= 1,
        api: step >= 1,
        order: step >= 2,
        job: step >= 2,
        worker: step >= 4,
        email: step >= 5
      },
      result: "staged",
      dim: false
    })),
    Match.when("transaction", () => {
      const rolledBack = mode === "rollback" && step >= 3
      const committed = mode === "commit" && step >= 3
      const order = step >= 1 && !rolledBack
      const job = step >= 2 && !rolledBack
      const check = Boolean.match(committed, { onTrue: () => "✓", onFalse: () => "" })
      const result = Boolean.match(step >= 3, { onTrue: () => mode, onFalse: () => "staged" })

      return {
        labels: {
          decision: Boolean.match(step >= 3, {
            onTrue: () => String.toUpperCase(mode),
            onFalse: () => "Uncommitted"
          }),
          order: Boolean.match(order, { onTrue: () => "#041", onFalse: () => "—" }),
          job: Boolean.match(job, { onTrue: () => "Confirmation", onFalse: () => "—" }),
          orderState: check,
          jobState: check,
          workerState: Boolean.match(rolledBack, {
            onTrue: () => "No job",
            onFalse: () => label("Waiting", "Waiting", "Waiting", "Waiting", "Claimed")
          }),
          progress: label(
            "Ready",
            "Insert order",
            "Submit confirmation",
            ...Boolean.match(rolledBack, {
              onTrue: () => ["Nothing persisted", "Nothing to claim"],
              onFalse: () => ["Both records committed", "Worker claims the job"]
            })
          )
        },
        nodes: { order, job, worker: committed && step === 4 },
        result,
        dim: false
      }
    }),
    Match.when("handoff", () => ({
      labels: {
        confirmationState: label("—", "Queued", "Running", "Running", "Running", "Succeeded"),
        invoiceState: label("—", "Queued", "Running", "Succeeded", "Succeeded", "Succeeded"),
        deliveryState: label("—", "—", "—", "Queued", "Running", "Succeeded"),
        progress: label(
          "Ready",
          "Two independent jobs",
          "Both handlers run",
          "Invoice saved + delivery submitted",
          "Delivery runs independently",
          "Both emails sent"
        )
      },
      nodes: { origin: step >= 1, confirmation: step >= 2, invoice: step >= 2, delivery: step >= 4 },
      result: "staged",
      dim: step < 3
    })),
    Match.exhaustive
  )
}

export const descriptions = {
  overview:
    "Illustration: the browser posts an order. The API commits the order and confirmation job together, then returns 201 Created to the browser. The worker sends email independently.",
  transaction:
    "Illustration: an order and a job are staged inside one transaction. Commit persists both; confirmed rollback persists neither. Only a committed, due job can be claimed by a worker. This does not depict an unknown commit outcome.",
  handoff:
    "Illustration: order placement produces independent confirmation and invoice jobs. Creating the invoice explicitly submits its delivery. Confirmation is not a prerequisite for invoice creation or delivery."
}
