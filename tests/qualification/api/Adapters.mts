import { assert } from "chai"
import * as Alchemy from "effect-jobs/alchemy"
import * as Postgres from "effect-jobs/postgres"
import * as Sqlite from "effect-jobs/sqlite"
import * as Array from "effect/Array"
import * as Effect from "effect/Effect"

assert.strictEqual(typeof Alchemy.durableObject, "function")
assert.strictEqual(typeof Alchemy.coordinator, "function")

Array.forEach([Postgres, Sqlite], (adapter) => {
  assert.strictEqual(typeof adapter.layer, "function")
  assert.strictEqual(typeof adapter.make, "function")
  assert(Object.isFrozen(adapter.migration))
})

assert.match(Array.join(Postgres.migration, "\n"), /created_at bigint not null/i)
assert.match(Array.join(Sqlite.migration, "\n"), /created_at integer not null/i)
export const postgres = (db: Postgres.Database) => Effect.asVoid(Postgres.make(db))
export const sqlite = (db: Sqlite.Database) => Effect.asVoid(Sqlite.make(db))
