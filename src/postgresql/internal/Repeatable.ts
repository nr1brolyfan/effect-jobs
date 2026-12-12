import { Effect, Result, type Duration } from "effect"
import * as Plan from "../../internal/repeat/Plan.js"
import * as Scheduler from "../../internal/repeat/Scheduler.js"
import { JobRepeatError, type Service } from "../../JobRepeat.js"
import {
  PostgreSqlApplication,
  PostgreSqlInvalidHandle
} from "../PostgreSqlTransaction.js"
import * as Schema from "../PostgreSqlSchema.js"
import { dbTime } from "./Rows.js"
import { insertOrCompareAt } from "./Producer.js"

const safe = <A, E>(effect: Effect.Effect<A, E>) =>
  Scheduler.safe(effect, (error) =>
    error instanceof PostgreSqlInvalidHandle && error.reason === "active-transaction"
      ? new JobRepeatError({
          reason: "active-transaction",
          commitKnowledge: "NotCommitted"
        })
      : undefined
  )

/** Explicit scheduler for an ordinary jobs mapping with repeatableMigration applied. No loop or DDL. */
export const makeRepeatable = (
  options: Schema.TableOptions & { readonly operationResponseBudget: Duration.Duration }
): Effect.Effect<
  Service,
  Schema.PostgreSqlConfigurationError | JobRepeatError,
  PostgreSqlApplication
> =>
  Effect.gen(function* () {
    const adapter = yield* PostgreSqlApplication
    const budget = yield* Scheduler.budgetMillis(options.operationResponseBudget)
    const { jobs, payloads, schedules, roots } = yield* Effect.try({
      try: () => {
        const mapping = Schema.tables(options)
        return {
          ...Schema.relations(mapping),
          schedules: `"${mapping.schema}"."${Schema.repeatableTableName(mapping)}"`,
          roots: `"${mapping.schema}"."${Schema.indexPrefix(mapping)}_flows"`
        }
      },
      catch: (error) =>
        error instanceof Schema.PostgreSqlConfigurationError
          ? error
          : new Schema.PostgreSqlConfigurationError({ field: "jobsTable" })
    })
    const transact: Scheduler.Store["transact"] = (key, create, decide) =>
      safe(
        adapter.ownedTransaction((query) =>
          Effect.gen(function* () {
            // A new key needs serialization too. A temporary cancelled row is
            // private to this transaction until the validated definition replaces it.
            const created =
              create &&
              (yield* query.query(
                `INSERT INTO ${schedules} (key,revision) VALUES ($1,1) ON CONFLICT (key) DO NOTHING RETURNING key`,
                [key]
              )).length === 1
            const [raw] = yield* query.query(
              `SELECT key,revision,next_at::float8 AS next_at,definition FROM ${schedules} WHERE key=$1 FOR UPDATE`,
              [key]
            )
            if (create && !raw) {
              return yield* Plan.corrupt()
            }
            const row =
              created || !raw
                ? null
                : yield* Effect.fromResult(
                    Result.mapError(Plan.decodeRow(raw), Plan.corrupt)
                  )
            const now = yield* dbTime(query)
            const change = yield* Effect.fromResult(decide(row, now))
            if (change.publication) {
              const [layout] = yield* query.query(
                "SELECT to_regclass($1) IS NULL AS ordinary",
                [roots]
              )
              if (layout?.ordinary !== true) {
                return yield* Plan.corrupt()
              }
              const result = yield* insertOrCompareAt(
                query,
                jobs,
                payloads,
                change.publication.prepared,
                now,
                budget,
                change.publication.jobId
              ).pipe(
                Effect.catchTags({
                  JobPolicyIncompatible: () => Effect.fail(Plan.incompatible()),
                  JobIntegrityConflict: () => Effect.fail(Plan.collision()),
                  JobOperatorRejected: () => Effect.fail(Plan.collision())
                })
              )
              if (result._tag !== "Inserted") {
                return yield* Plan.collision()
              }
            }
            const save = change.save
            if (save) {
              const updates = change.publication
                ? yield* query.query(
                    `UPDATE ${schedules} SET next_at=$2 WHERE key=$1 RETURNING key`,
                    [key, save.next_at]
                  )
                : yield* query.query(
                    `UPDATE ${schedules} SET revision=$2,definition=$3,next_at=$4 WHERE key=$1 RETURNING key`,
                    [key, save.revision, save.definition, save.next_at]
                  )
              if (updates.length !== 1) {
                return yield* Plan.corrupt()
              }
            }
            return change.value
          })
        )
      )

    return Scheduler.make(
      {
        transact,
        select: (limit) =>
          safe(
            adapter.ownedTransaction((query) =>
              Effect.gen(function* () {
                const now = yield* dbTime(query)
                // Rotate a bounded page independently of publication. A failing
                // definition cannot monopolize limit=1, even after process restart.
                const rows = yield* query.query(
                  `WITH page AS (
          SELECT key FROM ${schedules} WHERE next_at <= $1
          ORDER BY turn,next_at,key LIMIT $2 FOR UPDATE SKIP LOCKED
        )
        UPDATE ${schedules} s SET turn=(SELECT coalesce(max(turn),0)+1 FROM ${schedules})
        FROM page WHERE s.key=page.key RETURNING s.key,s.revision,s.next_at::float8 AS next_at`,
                  [now, limit]
                )
                return yield* Effect.fromResult(
                  Result.mapError(Plan.decodePage(rows), Plan.corrupt)
                )
              })
            )
          ),
        observe: safe(
          adapter.ownedTransaction((query) =>
            Effect.gen(function* () {
              const now = yield* dbTime(query)
              const [row] = yield* query.query(
                `SELECT min(next_at)::float8 AS next_at FROM ${schedules}`
              )
              return yield* Effect.fromResult(Scheduler.wake(now, row))
            })
          )
        )
      },
      budget
    )
  })
