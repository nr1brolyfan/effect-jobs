import { bigint, bigserial, boolean, doublePrecision, integer, pgTable, text } from "drizzle-orm/pg-core"

const time = (name: string) => bigint(name, { mode: "number" })

export const clock = pgTable("ej_clock", { singleton: integer("singleton").primaryKey() })
export const runs = pgTable("ej_runs", {
  sequence: bigserial("sequence", { mode: "number" }).primaryKey(),
  space: text("space").notNull(),
  id: text("id").notNull(),
  name: text("name").notNull(),
  version: integer("version").notNull(),
  key: text("dedup"),
  queue: text("queue").notNull(),
  state: text("state").notNull(),
  priority: integer("priority").notNull(),
  createdAt: time("created_at").notNull(),
  updatedAt: time("updated_at").notNull(),
  availableAt: time("available_at").notNull(),
  deadline: time("deadline"),
  leaseUntil: time("lease_until"),
  owner: text("owner"),
  generation: time("generation").notNull(),
  cleanupAt: time("cleanup_at"),
  parentId: text("parent_id"),
  position: integer("position"),
  triggerId: text("trigger_id"),
  revision: time("revision").notNull(),
  routed: boolean("routed").notNull(),
  fifoKey: text("fifo_key"),
  details: text("details").notNull(),
  json: text("payload").notNull(),
  projection: text("projection").notNull()
})
export const events = pgTable("ej_events", {
  space: text("space").notNull(),
  id: text("id").notNull(),
  cursor: time("cursor").notNull(),
  body: text("body").notNull()
})
export const queues = pgTable("ej_queues", { space: text("space").notNull(), queue: text("queue").notNull() })
export const operations = pgTable("ej_operations", {
  sequence: bigserial("sequence", { mode: "number" }).primaryKey(),
  space: text("space").notNull(),
  id: text("request_key").notNull(),
  target: text("target").notNull(),
  body: text("body")
})
export const requirements = pgTable("ej_requirements", {
  space: text("space").notNull(),
  id: text("id").notNull(),
  meter: text("meter").notNull(),
  capacity: integer("capacity").notNull()
})
export const meters = pgTable("ej_meters", {
  space: text("space").notNull(),
  id: text("id").notNull(),
  algorithm: text("algorithm").notNull(),
  used: doublePrecision("used").notNull(),
  last: time("last_at").notNull(),
  staleAt: time("stale_at")
})
export const triggers = pgTable("ej_triggers", {
  space: text("space").notNull(),
  id: text("id").notNull(),
  name: text("name").notNull(),
  version: integer("version").notNull(),
  due: time("due"),
  paused: boolean("paused").notNull(),
  body: text("body").notNull()
})
export const signals = pgTable("ej_signals", {
  space: text("space").notNull(),
  id: text("id").notNull(),
  state: text("state").notNull(),
  token: text("token").notNull()
})
