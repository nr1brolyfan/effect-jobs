import { boolean, pgTable, text } from "drizzle-orm/pg-core"

export const tenants = pgTable("tenants", {
  id: text("id").primaryKey(),
  enabled: boolean("enabled").notNull()
})
export const invoices = pgTable("invoices", {
  id: text("id").primaryKey(),
  tenant: text("tenant").notNull(),
  issued: boolean("issued").notNull()
})
export const receipts = pgTable("receipts", {
  key: text("key").primaryKey(),
  invoiceId: text("invoice_id").notNull(),
  runId: text("run_id")
})
