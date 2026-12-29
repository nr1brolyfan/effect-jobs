import assert from "node:assert/strict"
import { Effect } from "effect"
import * as Alchemy from "effect-jobs/alchemy"
import * as Postgres from "effect-jobs/postgres"
import * as Sqlite from "effect-jobs/sqlite"

assert.equal(typeof Alchemy.durableObject, "function")
assert.equal(typeof Alchemy.coordinator, "function")

for (const adapter of [Postgres, Sqlite]) {
  assert.equal(typeof adapter.layer, "function")
  assert.equal(typeof adapter.make, "function")
  assert(Object.isFrozen(adapter.migration))
}

assert.match(Postgres.migration.join("\n"), /created_at bigint not null/i)
assert.match(Sqlite.migration.join("\n"), /created_at integer not null/i)
export const postgres = (db: Postgres.Database) => Effect.asVoid(Postgres.make(db))
export const sqlite = (db: Sqlite.Database) => Effect.asVoid(Sqlite.make(db))
