import { Effect, Match, Result, type Duration } from "effect"
import { maximumMillis } from "../../JobPolicy.js"
import type { JobRepeatError, Service } from "../../JobRepeat.js"
import * as Plan from "../repeat/Plan.js"
import * as Scheduler from "../repeat/Scheduler.js"
import { attemptSql, checkOrdinaryLayout, storageTime, type Storage } from "./Storage.js"
import { workerTransactions } from "./Store.js"
import { insertOrCompare } from "./Transaction.js"

/** Apply alongside the ordinary jobs DDL inside each participating object. */
export const repeatableDdl = `
  CREATE TABLE IF NOT EXISTS jobRepeats (
    key TEXT PRIMARY KEY NOT NULL CHECK (length(key) BETWEEN 1 AND 128 AND key GLOB '[a-z]*' AND key NOT GLOB '*[^a-z0-9.-]*'),
    revision INTEGER NOT NULL CHECK (revision BETWEEN 1 AND 2147483647),
    definition TEXT,
    next_at INTEGER CHECK (next_at BETWEEN 1 AND ${maximumMillis}),
    turn INTEGER NOT NULL DEFAULT 0,
    CHECK (definition IS NOT NULL OR next_at IS NULL)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS repeatDue ON jobRepeats(next_at,key) WHERE next_at IS NOT NULL;
  CREATE INDEX IF NOT EXISTS repeatTurn ON jobRepeats(turn);
`

/** Same-object scheduler. Owns transactionSync and awaits sync before acknowledging writes. */
export const makeRepeatable = (
  native: Storage,
  options: { readonly operationResponseBudget: Duration.Duration }
): Effect.Effect<Service, JobRepeatError> =>
  Effect.gen(function* () {
    const budget = yield* Scheduler.budgetMillis(options.operationResponseBudget)
    const sql = native.sql
    const tx = workerTransactions(native)
    const transact: Scheduler.Store["transact"] = (key, _create, decide) =>
      Scheduler.safe(
        tx
          .transact(() =>
            Result.gen(function* () {
              yield* checkOrdinaryLayout(sql)
              const [raw] = yield* attemptSql(() =>
                sql
                  .exec(
                    "SELECT key,revision,next_at,definition FROM jobRepeats WHERE key=?",
                    key
                  )
                  .toArray()
              )
              const row = raw
                ? yield* Result.mapError(Plan.decodeRow(raw), Plan.corrupt)
                : null
              const now = yield* storageTime(sql)
              const change = yield* decide(row, now)
              const publication = change.publication
              if (publication) {
                const result = yield* Result.mapError(
                  insertOrCompare(sql, publication.prepared, budget, {
                    now,
                    jobId: publication.jobId
                  }),
                  (error) =>
                    Match.value(error).pipe(
                      Match.tag("JobPolicyIncompatible", Plan.incompatible),
                      Match.tag("JobIntegrityConflict", Plan.collision),
                      Match.tag("JobStoreProtocolError", Plan.corrupt),
                      Match.tag("SqliteSqlFault", (fault) => fault),
                      Match.exhaustive
                    )
                )
                if (result._tag !== "Inserted") {
                  return yield* Result.fail(Plan.collision())
                }
              }
              const save = change.save
              if (save) {
                const rows = yield* attemptSql(() =>
                  publication
                    ? sql
                        .exec(
                          "UPDATE jobRepeats SET next_at=? WHERE key=? RETURNING key",
                          save.next_at,
                          key
                        )
                        .toArray()
                    : sql
                        .exec(
                          `INSERT INTO jobRepeats(key,revision,definition,next_at) VALUES (?,?,?,?)
              ON CONFLICT(key) DO UPDATE SET revision=excluded.revision,definition=excluded.definition,next_at=excluded.next_at RETURNING key`,
                          key,
                          save.revision,
                          save.definition,
                          save.next_at
                        )
                        .toArray()
                )
                if (rows.length !== 1) {
                  return yield* Result.fail(Plan.corrupt())
                }
              }
              return change.value
            })
          )
          .pipe(Effect.tap(tx.sync))
      )
    return Scheduler.make(
      {
        transact,
        select: (limit) =>
          Scheduler.safe(
            tx
              .transact(() =>
                Result.gen(function* () {
                  yield* checkOrdinaryLayout(sql)
                  const now = yield* storageTime(sql)
                  const rows = yield* attemptSql(() =>
                    sql
                      .exec(
                        `
          UPDATE jobRepeats SET turn=(SELECT coalesce(max(turn),0)+1 FROM jobRepeats)
          WHERE key IN (SELECT key FROM jobRepeats WHERE next_at <= ? ORDER BY turn,next_at,key LIMIT ?)
          RETURNING key,revision,next_at`,
                        now,
                        limit
                      )
                      .toArray()
                  )
                  return yield* Result.mapError(Plan.decodePage(rows), Plan.corrupt)
                })
              )
              .pipe(Effect.tap(tx.sync))
          ),
        observe: Scheduler.safe(
          tx
            .transact(() =>
              Result.gen(function* () {
                const now = yield* storageTime(sql)
                const row = yield* attemptSql(() =>
                  sql.exec("SELECT min(next_at) AS next_at FROM jobRepeats").one()
                )
                return yield* Scheduler.wake(now, row)
              })
            )
            .pipe(Effect.tap(tx.sync))
        )
      },
      budget
    )
  })
