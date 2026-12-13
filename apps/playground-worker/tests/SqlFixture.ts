// Real Effect SQL compiler and transaction machinery; tests supply the finite driver.
// @effect-diagnostics unstableApiUsage:off
import * as Pg from "@effect/sql-pg/PgClient"
import { Effect, Stream } from "effect"
import * as Reactivity from "effect/reactivity/Reactivity"
import * as SqlClient from "effect/sql/SqlClient"
import type { Connection } from "effect/sql/SqlConnection"

export const connection = (execute: Connection["execute"]): Connection => ({
  execute,
  executeUnprepared: execute,
  executeRaw: (text, params) => execute(text, params, undefined),
  executeStream: () => Stream.die("Unexpected stream"),
  executeValues: () => Effect.die("Unexpected values"),
  executeValuesUnprepared: () => Effect.die("Unexpected values")
})

export const client = (driver: Connection) =>
  SqlClient.make({
    driver: "test",
    acquirer: Effect.succeed(driver),
    compiler: Pg.makeCompiler(),
    spanAttributes: []
  }).pipe(Effect.provide(Reactivity.layer))

// Keep the same physical client when the authority also needs the PgClient surface.
export const postgres = (sql: SqlClient.SqlClient): Pg.PgClient =>
  Object.assign(sql, {
    [Pg.TypeId]: Pg.TypeId,
    config: {},
    json: () => {
      throw new Error("Unexpected JSON fragment")
    },
    listen: () => Effect.die("Unexpected LISTEN"),
    notify: () => Effect.die("Unexpected NOTIFY"),
    poolStats: Effect.die("Unexpected pool stats")
  } satisfies Pick<Pg.PgClient, Pg.TypeId | "config" | "json" | "listen" | "notify" | "poolStats">)
