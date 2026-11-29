import { Data, Effect, Schema } from "effect"
import {
  jobPayloadFormatVersion,
  maximumJobPayloadBytes,
  maximumJobSemanticProjectionBytes
} from "../../JobContract.js"
import type { PreparedJob } from "../../JobContract.js"
import { JobAddress, OperationName, SlotName } from "../../JobIdentity.js"
import { BatchLimit } from "../../JobLifecycle.js"
import {
  EpochMillis,
  maximumMillis,
  PersistedJobPolicy,
  PositiveMillis
} from "../../JobPolicy.js"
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
  operation text NOT NULL,
  slot text NOT NULL,
  queue text NOT NULL,
  name text NOT NULL,
  version integer NOT NULL,
  policy jsonb NOT NULL,
  format_version integer NOT NULL CHECK (format_version = ${jobPayloadFormatVersion}),
  payload bytea NOT NULL CHECK (octet_length(payload) <= ${maximumJobPayloadBytes}),
  projection bytea NOT NULL CHECK (octet_length(projection) <= ${maximumJobSemanticProjectionBytes}),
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

export class RepeatableRegistrationConflict extends Data.TaggedError(
  "RepeatableRegistrationConflict"
)<Record<never, never>> {}

const ScheduleKey = Schema.String.pipe(
  Schema.check(Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/))
)
type Registration = typeof Registration.Type
const Registration = Schema.Struct({
  key: ScheduleKey,
  firstTickAt: EpochMillis,
  intervalMillis: PositiveMillis
})

const ScheduleRow = Schema.Struct({
  interval_millis: Integer.pipe(Schema.decodeTo(PositiveMillis)),
  generation: Schema.String,
  ...JobAddress.fields,
  operation: OperationName,
  slot: SlotName,
  policy: PersistedJobPolicy,
  format_version: Schema.Literal(jobPayloadFormatVersion),
  payload: Schema.instanceOf(Uint8Array).pipe(
    Schema.check(Schema.makeFilter((value) => value.byteLength <= maximumJobPayloadBytes))
  ),
  projection: Schema.instanceOf(Uint8Array).pipe(
    Schema.check(
      Schema.makeFilter((value) => value.byteLength <= maximumJobSemanticProjectionBytes)
    )
  )
})

type Candidate = typeof Candidate.Type
const Candidate = Schema.Struct({
  key: ScheduleKey,
  generation: Schema.String,
  nextTickAt: Integer.pipe(Schema.decodeTo(EpochMillis))
})

interface Options {
  readonly mapping: PostgreSqlSchema.Tables
  readonly adapter: ApplicationAdapter
  readonly operationResponseBudgetMillis: number
}

const invalidArtifact = () => new JobStoreProtocolError({ reason: "invalid-artifact" })
const invalidInput = () => new JobStoreProtocolError({ reason: "invalid-input" })

/** The prepared template is owned by this registration; only semantic bytes are compared. */
export const makeRegister = (options: Options) => {
  const schedules = relation(options.mapping)

  return (input: Registration, prepared: PreparedJob) =>
    Effect.gen(function* () {
      const definition = yield* Schema.decodeEffect(Registration)(input).pipe(
        Effect.mapError(invalidInput)
      )
      const policy = yield* Schema.encodeEffect(PersistedJobPolicy)(prepared.policy).pipe(
        Effect.mapError(invalidInput)
      )
      const { catalog, producer, encoded } = prepared
      const payload = new Uint8Array(encoded.payloadBytes)
      const projection = new Uint8Array(encoded.semanticProjectionBytes)
      return yield* options.adapter.ownedTransaction((query) =>
        Effect.gen(function* () {
          const generation = yield* Effect.sync(() => globalThis.crypto.randomUUID())
          const values = [
            definition.key,
            definition.firstTickAt,
            definition.intervalMillis,
            producer.operation,
            producer.slot,
            catalog.queue,
            catalog.name,
            catalog.version,
            JSON.stringify(policy),
            encoded.formatVersion,
            projection
          ]
          const inserted = yield* query.query(
            `INSERT INTO ${schedules} (schedule_key, first_tick_at, interval_millis, operation,
             slot, queue, name, version, policy, format_version, projection, payload, generation, next_tick_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$2)
             ON CONFLICT (schedule_key) DO NOTHING RETURNING generation`,
            [...values, payload, generation]
          )
          if (inserted.length === 1) {
            return { generation }
          }
          const [existing] = yield* query.query(
            `SELECT generation::text FROM ${schedules}
             WHERE schedule_key=$1 AND first_tick_at=$2 AND interval_millis=$3 AND operation=$4
               AND slot=$5 AND queue=$6 AND name=$7 AND version=$8 AND policy=$9
               AND format_version=$10 AND projection=$11 FOR UPDATE`,
            values
          )
          if (existing === undefined) {
            return yield* new RepeatableRegistrationConflict()
          }
          return yield* Schema.decodeUnknownEffect(
            Schema.Struct({ generation: Schema.String })
          )(existing).pipe(Effect.mapError(invalidArtifact))
        })
      )
    })
}

/** Observe a bounded due page; each item must still pass its own transaction fence. */
export const makeDue = (options: Options) => {
  const schedules = relation(options.mapping)
  return (input: number) =>
    Effect.gen(function* () {
      const limit = yield* Schema.decodeEffect(BatchLimit)(input).pipe(
        Effect.mapError(invalidInput)
      )
      return yield* options.adapter.ownedTransaction((query) =>
        Effect.gen(function* () {
          const now = yield* dbTime(query)
          const rows = yield* query.query(
            `SELECT schedule_key AS key, generation::text, next_tick_at AS "nextTickAt"
             FROM ${schedules} WHERE next_tick_at <= $1 ORDER BY next_tick_at, schedule_key LIMIT $2`,
            [now, limit]
          )
          return yield* Schema.decodeUnknownEffect(Schema.Array(Candidate))(rows).pipe(
            Effect.mapError(invalidArtifact)
          )
        })
      )
    })
}

/** Read the stored template under the same lock that protects the cursor. */
export const makeTick = (options: Options) => {
  const schedules = relation(options.mapping)
  const { jobs, payloads } = PostgreSqlSchema.relations(options.mapping)

  return (candidate: Candidate) =>
    options.adapter.ownedTransaction((query) =>
      Effect.gen(function* () {
        const fence = [candidate.key, candidate.generation, candidate.nextTickAt]
        const [row] = yield* query.query(
          `SELECT interval_millis, generation::text, operation, slot, queue, name, version,
                  policy, format_version, payload, projection FROM ${schedules}
           WHERE schedule_key=$1 AND generation=$2 AND next_tick_at=$3 FOR UPDATE`,
          fence
        )
        if (row === undefined) {
          return undefined
        }
        const schedule = yield* Schema.decodeUnknownEffect(ScheduleRow)(row).pipe(
          Effect.mapError(invalidArtifact)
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
            catalog: {
              queue: schedule.queue,
              name: schedule.name,
              version: schedule.version
            },
            producer: {
              operation: schedule.operation,
              slot: schedule.slot,
              operationId: `repeatable/${schedule.generation}/${plan.scheduledAt}`
            },
            policy: schedule.policy,
            encoded: {
              formatVersion: schedule.format_version,
              payloadBytes: schedule.payload,
              semanticProjectionBytes: schedule.projection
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
