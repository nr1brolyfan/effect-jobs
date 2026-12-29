import { integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core"

export const clock = sqliteTable("ej_clock", { singleton: integer("singleton").primaryKey() })
export const runs = sqliteTable("ej_runs", {
  sequence: integer("sequence").primaryKey({ autoIncrement: true }),
  space: text("space").notNull(),
  id: text("id").notNull(),
  name: text("name").notNull(),
  version: integer("version").notNull(),
  key: text("dedup"),
  queue: text("queue").notNull(),
  state: text("state").notNull(),
  priority: integer("priority").notNull(),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
  availableAt: integer("available_at").notNull(),
  deadline: integer("deadline"),
  leaseUntil: integer("lease_until"),
  owner: text("owner"),
  generation: integer("generation").notNull(),
  cleanupAt: integer("cleanup_at"),
  parentId: text("parent_id"),
  position: integer("position"),
  triggerId: text("trigger_id"),
  revision: integer("revision").notNull(),
  routed: integer("routed", { mode: "boolean" }).notNull(),
  fifoKey: text("fifo_key"),
  details: text("details").notNull(),
  json: text("payload").notNull(),
  projection: text("projection").notNull()
})
export const events = sqliteTable("ej_events", {
  space: text("space").notNull(),
  id: text("id").notNull(),
  cursor: integer("cursor").notNull(),
  body: text("body").notNull()
})
export const operations = sqliteTable("ej_operations", {
  sequence: integer("sequence").primaryKey({ autoIncrement: true }),
  space: text("space").notNull(),
  id: text("request_key").notNull(),
  target: text("target").notNull(),
  body: text("body")
})
export const queues = sqliteTable("ej_queues", {
  space: text("space").notNull(),
  queue: text("queue").notNull()
})
export const requirements = sqliteTable("ej_requirements", {
  space: text("space").notNull(),
  id: text("id").notNull(),
  meter: text("meter").notNull(),
  capacity: integer("capacity").notNull()
})
export const meters = sqliteTable("ej_meters", {
  space: text("space").notNull(),
  id: text("id").notNull(),
  algorithm: text("algorithm").notNull(),
  used: real("used").notNull(),
  last: integer("last_at").notNull(),
  staleAt: integer("stale_at")
})
export const triggers = sqliteTable("ej_triggers", {
  space: text("space").notNull(),
  id: text("id").notNull(),
  name: text("name").notNull(),
  version: integer("version").notNull(),
  due: integer("due"),
  paused: integer("paused", { mode: "boolean" }).notNull(),
  body: text("body").notNull()
})
export const signals = sqliteTable("ej_signals", {
  space: text("space").notNull(),
  id: text("id").notNull(),
  state: text("state").notNull(),
  token: text("token").notNull()
})
