import { Schema } from "effect"
import * as FailureCode from "effect-jobs/FailureCode"
import type { ProviderWorkload } from "./ScenarioPayloads.js"

// Only bounded identifiers enter storage. The UI can describe them without
// retaining provider responses, user input or transport errors.
const reason = (value: string, title: string, explanation: string) => ({
  code: FailureCode.define({ value }).value,
  title,
  explanation
})

const documents = {
  retry: [
    reason("renderer_busy", "Renderer busy", "All PDF renderers are processing other invoices."),
    reason("archive_unavailable", "Archive offline", "The document archive is temporarily unavailable.")
  ],
  dead: [
    reason("invoice_voided", "Invoice voided", "The invoice was voided before the export started."),
    reason(
      "billing_profile_missing",
      "Billing profile missing",
      "The order has no billing profile for the invoice."
    )
  ],
  isolated: [
    reason("tax_total_mismatch", "Tax total mismatch", "The invoice tax does not match the order ledger."),
    reason(
      "invoice_revision_conflict",
      "Invoice revision conflict",
      "Two invoice revisions claim the same number."
    )
  ]
}

export const profiles = {
  "welcome-email": {
    retry: [
      reason("smtp_rate_limited", "SMTP rate limit", "The mail relay temporarily limited outgoing messages."),
      reason(
        "mailbox_busy",
        "Mailbox busy",
        "The receiving mail server returned 450 and requested a later attempt."
      )
    ],
    dead: [
      reason(
        "recipient_not_found",
        "Recipient not found",
        "The recipient server returned 550: no such mailbox."
      ),
      reason(
        "domain_not_found",
        "Mail domain not found",
        "The recipient domain has no DNS records for email delivery."
      )
    ],
    isolated: [
      reason("consent_conflict", "Consent conflict", "The subscription and consent records disagree."),
      reason(
        "recipient_conflict",
        "Recipient conflict",
        "Two customer accounts claim the same email address."
      )
    ]
  },
  "image-processing": {
    retry: [
      reason("image_pool_busy", "Image workers busy", "No image worker has capacity for a resize request."),
      reason(
        "asset_store_offline",
        "Asset store offline",
        "The source image store is temporarily unavailable."
      )
    ],
    dead: [
      reason(
        "unsupported_format",
        "Unsupported format",
        "The uploaded image uses an unsupported file format."
      ),
      reason("image_too_large", "Image too large", "The source image exceeds the 40 megapixel limit.")
    ],
    isolated: [
      reason(
        "checksum_mismatch",
        "Checksum mismatch",
        "The source image checksum differs from the upload manifest."
      ),
      reason("asset_owner_conflict", "Asset owner conflict", "The image belongs to a different storefront.")
    ]
  },
  "webhook-delivery": {
    retry: [
      reason("http_429", "HTTP 429 · Rate limit", "The receiving endpoint asked for a slower delivery rate."),
      reason("http_503", "HTTP 503 · Unavailable", "The receiving service is temporarily unavailable.")
    ],
    dead: [
      reason("http_410", "HTTP 410 · Gone", "The destination has permanently retired this webhook endpoint."),
      reason("http_422", "HTTP 422 · Invalid event", "The endpoint rejected the event schema version.")
    ],
    isolated: [
      reason(
        "signature_mismatch",
        "Signature mismatch",
        "The event signature does not match the registered signing key."
      ),
      reason(
        "event_id_conflict",
        "Event ID conflict",
        "A different event body already uses this delivery ID."
      )
    ]
  },
  "catalog-sync": {
    retry: [
      reason("feed_locked", "Feed locked", "Another import holds the product feed lock."),
      reason(
        "catalog_rate_limited",
        "Catalog rate limit",
        "The sales channel temporarily limited catalog updates."
      )
    ],
    dead: [
      reason("sku_discontinued", "SKU discontinued", "The supplier retired this SKU from the product feed."),
      reason("category_removed", "Category removed", "The destination category no longer exists.")
    ],
    isolated: [
      reason("duplicate_sku", "Duplicate SKU", "Two product variants share a SKU in the incoming feed."),
      reason(
        "price_outlier",
        "Price out of range",
        "The new price differs from the published price by more than 80%."
      )
    ]
  },
  "simulated-payment": {
    retry: [
      reason(
        "issuer_unavailable",
        "Issuer unavailable",
        "The card issuer is temporarily unavailable for authorization."
      ),
      reason(
        "gateway_busy",
        "Gateway busy",
        "The payment gateway is temporarily refusing new authorizations."
      )
    ],
    dead: [
      reason("card_expired", "Card expired", "The issuer declined the payment because the card has expired."),
      reason(
        "insufficient_funds",
        "Insufficient funds",
        "The issuer declined the charge due to insufficient funds."
      )
    ],
    isolated: [
      reason("amount_mismatch", "Amount mismatch", "The capture amount differs from the authorized total."),
      reason(
        "currency_mismatch",
        "Currency mismatch",
        "The settlement currency differs from the order currency."
      )
    ]
  },
  "private-data-export": documents,
  "synthetic-document-export": documents
} satisfies Record<ProviderWorkload, typeof documents>

const unique = [...new Set(Object.values(profiles))]

// A review hold or a technical fault is never proof of rejection. The ledger
// and terminal state must still be checked, including for previous v1 codes.
export const RejectionCode = Schema.Literals([
  "fake_provider_terminal_rejected",
  "fake_provider_retry_rejected",
  ...unique.flatMap((profile) => [...profile.retry, ...profile.dead].map((failure) => failure.code))
])

export const reasons = new Map<string, ReturnType<typeof reason>>(
  unique.flatMap((profile) =>
    [...profile.retry, ...profile.dead, ...profile.isolated].map(
      (failure) => [failure.code, failure] as const
    )
  )
)
