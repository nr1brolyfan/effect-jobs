/** Read-only qualification of the application-applied flow layout. */
import { Data, Effect, Result } from "effect"
import { flowDdl } from "./Flow.js"
import { attemptSql, ddl, type SqlStorage, type Storage } from "./Storage.js"
import { workerTransactions } from "./Store.js"

export class SqliteFlowNotReady extends Data.TaggedError("SqliteFlowNotReady")<{
  readonly reason: "layout" | "constraints"
}> {}

// SQLite strips IF NOT EXISTS in sqlite_schema. This accepts the bundled layout,
// not arbitrary equivalents. Squash formatting whitespace, never string contents.
const canonical = (sql: string) =>
  sql
    .trim()
    .split(/('(?:[^']|'')*')/u)
    .map((part, index) => (index % 2 === 0 ? part.replace(/\s+/gu, " ") : part))
    .join("")
    .replace(/^CREATE (TABLE|INDEX) IF NOT EXISTS /u, "CREATE $1 ")

// These fixed DDL fragments do not contain semicolons in literals or triggers.
const expected = new Set(
  `${ddl}${flowDdl}`
    .split(";")
    .filter((part) => part.trim() !== "")
    .map(canonical)
)

export const checkFlowLayout = (sql: SqlStorage) =>
  Result.gen(function* () {
    const rows = yield* attemptSql(() =>
      sql
        .exec(
          `SELECT sql FROM sqlite_schema
     WHERE name IN ('jobs','payloads','due','expired','flowRoots','flowMembers','flowMemberPages','flowCleanupDue')
       OR (type='trigger' AND tbl_name IN ('jobs','payloads','flowRoots','flowMembers'))
     LIMIT ?`,
          expected.size + 1
        )
        .toArray()
    )
    if (
      rows.length !== expected.size ||
      !rows.every(
        (row) => typeof row.sql === "string" && expected.has(canonical(row.sql))
      )
    ) {
      return yield* Result.fail(new SqliteFlowNotReady({ reason: "layout" }))
    }
    const { foreign_keys } = yield* attemptSql(() =>
      sql.exec("PRAGMA foreign_keys").one()
    )
    const { ignore_check_constraints } = yield* attemptSql(() =>
      sql.exec("PRAGMA ignore_check_constraints").one()
    )
    if (foreign_keys !== 1 || ignore_check_constraints !== 0) {
      return yield* Result.fail(new SqliteFlowNotReady({ reason: "constraints" }))
    }
  })

export const readyFlow = (native: Storage) => {
  const { transact } = workerTransactions(native)
  return transact(() => checkFlowLayout(native.sql)).pipe(Effect.asVoid)
}
