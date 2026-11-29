import { Data, Effect, Schema } from "effect"
import type { PreparedJob } from "../../JobContract.js"
import { maximumMillis, PositiveMillis } from "../../JobPolicy.js"
import { JobStoreProtocolError } from "../../JobStore.js"
import * as RepeatableTick from "../../internal/RepeatableTick.js"
import * as PostgreSqlSchema from "../PostgreSqlSchema.js"
import type { ApplicationAdapter } from "../PostgreSqlTransaction.js"
import { insertOrCompareAt } from "./Producer.js"
import { dbTime, Integer } from "./Rows.js"

const relation = (mapping: PostgreSqlSchema.Tables) => {
  const checked = PostgreSqlSchema.tables(mapping)
  const name = `${PostgreSqlSchema.indexPrefix(checked)}_repeatable`
  if (name === checked.jobsTable || name === checked.payloadsTable) {
    throw new PostgreSqlSchema.PostgreSqlConfigurationError({
      field: name === checked.jobsTable ? "jobsTable" : "payloadsTable"
    })
  }
  return `"${checked.schema}"."${name}"`
}

/** Optional schema. Neither startup nor an ordinary jobs migration creates it. */
export const migration = (mapping: PostgreSqlSchema.Tables) => {
  const schedules = relation(mapping)
  return `CREATE TABLE ${schedules} (
  schedule_key text PRIMARY KEY CHECK (octet_length(schedule_key) BETWEEN 1 AND 128),
  generation uuid NOT NULL UNIQUE,
  first_tick_at bigint NOT NULL CHECK (first_tick_at BETWEEN 1 AND ${maximumMillis}),
  interval_millis bigint NOT NULL CHECK (interval_millis BETWEEN 1 AND ${maximumMillis}),
  next_tick_at bigint,
  CHECK (next_tick_at IS NULL OR (
    next_tick_at BETWEEN first_tick_at AND ${maximumMillis}
    AND (next_tick_at - first_tick_at) % interval_millis = 0
  ))
);
CREATE INDEX "${PostgreSqlSchema.indexPrefix(mapping)}_repeat_due" ON ${schedules}
  (next_tick_at, schedule_key) WHERE next_tick_at IS NOT NULL;`
}

export class RepeatableTickConflict extends Data.TaggedError("RepeatableTickConflict")<
  Record<never, never>
> {}

const ScheduleRow = Schema.Struct({
  interval_millis: Integer.pipe(Schema.decodeTo(PositiveMillis)),
  generation: Schema.String
})

interface Candidate {
  readonly key: string
  readonly generation: string
  readonly nextTickAt: number
}

interface Options {
  readonly mapping: PostgreSqlSchema.Tables
  readonly adapter: ApplicationAdapter
  readonly operationResponseBudgetMillis: number
}

/** Internal commit boundary. The caller binds the prepared job to the observed generation. */
export const makeTick = (options: Options) => {
  const schedules = relation(options.mapping)
  const { jobs, payloads } = PostgreSqlSchema.relations(options.mapping)

  return (candidate: Candidate, prepared: PreparedJob) =>
    options.adapter.ownedTransaction((query) =>
      Effect.gen(function* () {
        const fence = [candidate.key, candidate.generation, candidate.nextTickAt]
        const [row] = yield* query.query(
          `SELECT interval_millis, generation::text FROM ${schedules}
           WHERE schedule_key=$1 AND generation=$2 AND next_tick_at=$3 FOR UPDATE`,
          fence
        )
        if (row === undefined) {
          return undefined
        }
        const schedule = yield* Schema.decodeUnknownEffect(ScheduleRow)(row).pipe(
          Effect.mapError(() => new JobStoreProtocolError({ reason: "invalid-artifact" }))
        )
        const now = yield* dbTime(query)
        const plan = RepeatableTick.plan({
          nextTickAt: candidate.nextTickAt,
          intervalMillis: schedule.interval_millis,
          observedAt: now
        })
        if (plan === undefined) {
          return undefined
        }

        const enqueued = yield* insertOrCompareAt(
          query,
          jobs,
          payloads,
          {
            ...prepared,
            producer: {
              operation: prepared.producer.operation,
              slot: prepared.producer.slot,
              operationId: `repeatable/${schedule.generation}/${plan.scheduledAt}`
            },
            availableAt: plan.scheduledAt
          },
          now,
          options.operationResponseBudgetMillis
        )
        // A previous committed tick would already have moved the cursor. An existing
        // identity with the cursor still unchanged is a conflict, not proof of a tick.
        if (enqueued._tag !== "Inserted") {
          return yield* new RepeatableTickConflict()
        }

        const updated = yield* query.query(
          `UPDATE ${schedules} SET next_tick_at=$4
           WHERE schedule_key=$1 AND generation=$2 AND next_tick_at=$3 RETURNING schedule_key`,
          [...fence, plan.nextTickAt]
        )
        if (updated.length !== 1) {
          return yield* new RepeatableTickConflict()
        }
        return { jobId: enqueued.jobId, ...plan }
      })
    )
}
