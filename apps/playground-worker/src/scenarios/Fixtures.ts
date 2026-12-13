import { sandbox } from "@effect-jobs/playground-contracts/Fixtures"
import { JobDetail } from "@effect-jobs/playground-contracts/Jobs"
import * as Catalogs from "@effect-jobs/playground-contracts/ScenarioCatalogs"
import { profiles as failures } from "@effect-jobs/playground-contracts/ScenarioFailures"
import { purchases } from "@effect-jobs/playground-contracts/Storefront"
import { Schema } from "effect"
import * as Policy from "effect-jobs/JobPolicy"
import * as Definitions from "./Definitions.js"

const now = 1_800_000_000_000

// Synthetic DTO fixtures only, never persisted lifecycle writes or observed history.
// Unknown has Active state; delayed has Pending state and future availability.
const profiles = [
  { label: "pending", state: "Pending", attempts: 0, stalls: 0, code: null },
  { label: "delayed", state: "Pending", attempts: 0, stalls: 0, code: null },
  { label: "active", state: "Active", attempts: 0, stalls: 0, code: null },
  {
    label: "retry",
    state: "RetryScheduled",
    attempts: 1,
    stalls: 0,
    code: failures["private-data-export"].retry[0]!.code
  },
  { label: "cancelled", state: "Cancelled", attempts: 0, stalls: 0, code: null },
  { label: "completed", state: "Completed", attempts: 1, stalls: 0, code: null },
  {
    label: "dead",
    state: "Dead",
    attempts: 1,
    stalls: 0,
    code: failures["synthetic-document-export"].dead[0]!.code
  },
  {
    label: "isolated",
    state: "Isolated",
    attempts: 1,
    stalls: 0,
    code: failures["welcome-email"].isolated[0]!.code
  },
  { label: "unknown", state: "Active", attempts: 0, stalls: 0, code: null },
  { label: "recovered", state: "Pending", attempts: 0, stalls: 1, code: null }
] as const

const catalogs = [
  Catalogs.WelcomeEmail,
  Catalogs.ImageProcessing,
  Catalogs.WebhookDelivery,
  Catalogs.PrivateDataExport,
  Catalogs.CatalogSync,
  Catalogs.SimulatedPayment,
  Catalogs.SyntheticDocumentExport
]

export const dashboard = profiles.map((profile, index) => ({
  label: profile.label,
  detail: Schema.decodeUnknownSync(JobDetail)(
    {
      sandbox: sandbox.ref,
      job: {
        jobId: `synthetic-${profile.label}`,
        catalog: catalogs[index % catalogs.length]!.catalog,
        state: profile.state,
        availableAt: profile.label === "delayed" ? now + 60_000 : now,
        updatedAt: now,
        completedAt:
          profile.state === "Completed" || profile.state === "Dead" || profile.state === "Cancelled"
            ? now
            : null,
        finalizedAttempts: profile.attempts,
        stalledCount: profile.stalls,
        lifecycleVersion: profile.label === "pending" || profile.label === "delayed" ? 0 : 2,
        lastFailureCode: profile.code
      },
      createdAt: null,
      payload: { _tag: "Unavailable", reason: "not-stored" },
      result: { _tag: "Unavailable", reason: "not-stored" },
      history: { coverage: "RetainedFacts", attempts: null, items: [], nextCursor: null },
      provider: null,
      lineage: null,
      problem: null,
      related: { items: [], nextCursor: null },
      eligibility: {
        redrive: { enabled: false, reason: "public-read-only" },
        correctedRedrive: { enabled: false, reason: "public-read-only" }
      },
      producer: {
        operation: Definitions.operation,
        operationId: `synthetic-fixture-${index}`,
        slot: "welcome-email"
      },
      policy: Policy.defaultPolicy,
      relations: {
        syntheticActor: purchases[index]!.identity.actor,
        syntheticTenant: purchases[index]!.identity.tenant,
        syntheticOrderId: purchases[index]!.identity.order
      },
      ...(profile.label === "unknown"
        ? { observation: { source: "mock", observedAt: now, outcome: "unknown" } }
        : {})
    },
    { onExcessProperty: "error" }
  )
}))
