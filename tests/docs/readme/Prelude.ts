// Imports/setup omitted by the README are explicit here, never invented exports.
// Ordinary application services below are test fixtures, not library APIs.
export const names = [
  "overview",
  "contracts",
  "application",
  "handler",
  "slots",
  "node-worker",
  "bounded",
  "native",
  "standalone",
  "codes",
  "failures",
  "policy",
  "encrypted",
  "private-handler",
  "migration",
  "drizzle",
  "indexes"
] as const

type Name = (typeof names)[number]
export const imports = `import "effect/Schema"
import { Context, DateTime, Duration, Effect, Layer, Match, Schema } from "effect"
import * as Job from "effect-jobs/Job"
import * as JobApi from "effect-jobs/JobApi"
import * as JobGroup from "effect-jobs/JobGroup"
import * as JobQueue from "effect-jobs/JobQueue"
import * as JobProducer from "effect-jobs/JobProducer"
import * as JobPolicy from "effect-jobs/JobPolicy"
import * as Retry from "effect-jobs/JobRetryPolicy"
import * as JobPayload from "effect-jobs/JobPayload"
import * as Codec from "effect-jobs/JobPayloadCodec"
import * as Worker from "effect-jobs/JobWorker"
import * as JobStorage from "effect-jobs/JobStorage"
import * as JobSchedule from "effect-jobs/JobSchedule"
import * as Polling from "effect-jobs/JobPolling"
import * as PostgreSqlJobs from "effect-jobs/PostgreSqlJobs"
import * as PostgreSqlNative from "effect-jobs/PostgreSqlNative"
import * as PostgreSqlSchema from "effect-jobs/PostgreSqlSchema"
import * as FailureCode from "effect-jobs/FailureCode"
import { JobFailures } from "effect-jobs/JobFailure"
import { JobEnqueue } from "effect-jobs/JobEnqueue"
`

const common = [
  "BillingQueue",
  "SendReceipt",
  "BillingJobs",
  "ApplicationJobs",
  "Definitions",
  "DefinitionsLayer",
  "CapturedDefinitionsLayer",
  "GeneratePdf"
]

const fixtures = [
  "jobs",
  "ApplicationPostgresLayer",
  "invoices",
  "operationId",
  "invoiceId",
  "deliveryTimeMillis",
  "ReceiptMailer",
  "ReceiptMailerLayer",
  "ReceiptTemplates",
  "EmailProvider",
  "PrivateReceiptMailer",
  "InvoicePdfRenderer",
  "InvoicePdfRendererLayer",
  "receiptPolicy",
  "WorkerLayer",
  "ReceiptHandler",
  "issueInvoice",
  "IssueInvoice",
  "tables",
  "BillingWorkerLayer"
]

// Only complete fences are wrapped; code inside each fence remains byte-for-byte.
export const wrap = (name: Name, code: string) => {
  if (!names.includes(name)) {
    throw new Error(`Unknown fence ${name}`)
  }

  const defined = [...code.matchAll(/(?:const|class) (\w+)/g)].map((m) => m[1])
  const shared = common.filter((binding) => !defined.includes(binding))
  const app = fixtures.filter((binding) => !defined.includes(binding))
  let prefix = imports

  if (shared.length && name !== "contracts") {
    prefix += `import { ${shared.join(", ")} } from "./contracts.js"\n`
  }

  if (app.length && name !== "contracts") {
    prefix += `import { ${app.join(", ")} } from "./Fixture.js"\n`
  }

  if (["drizzle", "indexes", "native"].includes(name)) {
    prefix +=
      'import { makeJobTables } from "effect-jobs/PostgreSqlDrizzleSchema"\nimport { index } from "drizzle-orm/pg-core"\n'
  }

  if (name === "native") {
    prefix +=
      'import * as PgClient from "@effect/sql-pg/PgClient"\nimport * as nativeDrizzle from "drizzle-orm/effect-postgres"\nimport { pgTable, text } from "drizzle-orm/pg-core"\nconst invoiceTable = pgTable("invoices", { id: text("id").primaryKey() })\n'
  }

  if (name === "node-worker") {
    prefix +=
      'import * as PgClient from "@effect/sql-pg/PgClient"\nimport * as NodeRuntime from "@effect/platform-node/NodeRuntime"\n'
  }

  const generators = [
    "overview",
    "slots",
    "node-worker",
    "bounded",
    "native",
    "standalone",
    "policy",
    "migration"
  ]

  if (generators.includes(name)) {
    const exports: Partial<Record<Name, string>> = {
      overview: "{ SendReceipt, IssueInvoice, ReceiptHandler, jobs }",
      slots: "IssueInvoiceWithPdf",
      "node-worker": "WorkerLayer",
      policy: "receiptPolicy",
      migration: "{ tables, ddl }"
    }

    return (
      prefix +
      `export const snippet = Effect.gen(function* () {\n${code}\n` +
      (exports[name] ? `return ${exports[name]}\n` : "") +
      "})\n"
    )
  }

  if (name === "failures") {
    prefix += 'import { Codes } from "./codes.js"\n'
  }

  if (name === "private-handler") {
    prefix += 'import { PrivateDefinitions } from "./encrypted.js"\n'
  }

  const host: Partial<Record<Name, string>> = {
    contracts: `export const capturedDefinitions = Effect.runSync(DefinitionsProgram)
export const CapturedDefinitionsLayer = Layer.succeed(Definitions, capturedDefinitions)
export const { BillingQueue, SendReceipt, BillingJobs, ApplicationJobs } = capturedDefinitions
export const GeneratePdf = Effect.runSync(Job.make({ name: "invoice.generate-pdf", payload: Schema.Struct({ invoiceId: Schema.String }) }))`,
    application: `export const application = Effect.runSync(ApplicationProgram.pipe(Effect.provide(CapturedDefinitionsLayer)))
export const { IssueInvoice, issueInvoice } = application`,
    encrypted: `export const capturedPrivateDefinitions = Effect.runSync(PrivateDefinitionsProgram.pipe(Effect.provide(CapturedDefinitionsLayer)))
export const CapturedPrivateDefinitionsLayer = Layer.succeed(PrivateDefinitions, capturedPrivateDefinitions)
export { PrivateDefinitions, PrivateDefinitionsLayer, requestPrivateReceipt, ReceiptSealer, ReceiptOpener }`
  }

  const exportBindings: Partial<Record<Name, string>> = {
    handler: "ReceiptHandler",
    codes: "Codes",
    failures: "ReceiptHandler",
    "private-handler": "PrivateReceiptHandler",
    drizzle: "jobTables",
    indexes: "jobTables"
  }

  return (
    prefix +
    code +
    (host[name] ? `\n${host[name]}\n` : "") +
    (exportBindings[name] ? `\nexport { ${exportBindings[name]} }\n` : "")
  )
}
