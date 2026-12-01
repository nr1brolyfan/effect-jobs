import { Data, DateTime, Duration, Effect, Schema } from "effect"
import {
  JobPolicyIncompatible,
  jobPayloadFormatVersion,
  maximumJobPayloadBytes,
  maximumJobSemanticProjectionBytes
} from "../../JobContract.js"
import type { PreparedJob } from "../../JobContract.js"
import { JobAddress, OperationName, SlotName } from "../../JobIdentity.js"
import { JobId } from "../../JobId.js"
import { BatchLimit, JobState } from "../../JobLifecycle.js"
import { EpochMillis, PersistedJobPolicy, PositiveMillis } from "../../JobPolicy.js"
import { JobStoreProtocolError } from "../../JobStore.js"
import * as RepeatableTick from "../../internal/RepeatableTick.js"
import { JobInstant } from "../../internal/Time.js"
import * as PostgreSqlSchema from "../PostgreSqlSchema.js"
import type { ApplicationAdapter } from "../PostgreSqlTransaction.js"
import { insertOrCompareAt } from "./Producer.js"
import { dbTime, Integer } from "./Rows.js"

export class RepeatableTickConflict extends Data.TaggedError("RepeatableTickConflict")<
  Record<never, never>
> {}

export class RepeatableRegistrationConflict extends Data.TaggedError(
  "RepeatableRegistrationConflict"
)<Record<never, never>> {}

const ScheduleKey = Schema.String.pipe(
  Schema.check(Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/))
)
export type Registration = typeof Registration.Type
const Registration = Schema.Struct({
  key: ScheduleKey,
  firstTickAt: JobInstant,
  every: Schema.Duration.pipe(
    Schema.check(
      Schema.makeFilter((value) => {
        const millis = Duration.toMillis(value)
        return (
          Schema.is(PositiveMillis)(millis) &&
          Duration.equals(value, Duration.millis(millis))
        )
      })
    )
  )
})

const Inspect = Schema.Struct({ key: ScheduleKey, limit: BatchLimit })
const InstantColumn = Integer.pipe(
  Schema.decodeTo(EpochMillis),
  Schema.decodeTo(Schema.DateTimeUtcFromMillis)
)
const Occurrence = Schema.Struct({
  jobId: JobId,
  scheduleKey: ScheduleKey,
  scheduledFor: InstantColumn,
  state: JobState
})
const InspectionRow = Schema.Struct({
  key: ScheduleKey,
  firstTickAt: InstantColumn,
  every: Integer.pipe(
    Schema.decodeTo(PositiveMillis),
    Schema.decodeTo(Schema.DurationFromMillis)
  ),
  nextTickAt: InstantColumn.pipe(Schema.NullOr),
  occurrences: Schema.Array(Occurrence)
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
  const schedules = PostgreSqlSchema.repeatableRelation(options.mapping)

  return (input: Registration, prepared: PreparedJob) =>
    Effect.gen(function* () {
      const definition = yield* Schema.decodeEffect(Registration)(input).pipe(
        Effect.mapError(invalidInput)
      )
      const policy = yield* Schema.encodeEffect(PersistedJobPolicy)(prepared.policy).pipe(
        Effect.mapError(invalidInput)
      )
      const requiredMillis = options.operationResponseBudgetMillis
      const reserveMillis =
        prepared.policy.leaseDurationMillis - prepared.policy.attemptTimeoutMillis
      if (reserveMillis < requiredMillis) {
        return yield* new JobPolicyIncompatible({ reserveMillis, requiredMillis })
      }
      const { catalog, producer, encoded } = prepared
      const payload = new Uint8Array(encoded.payloadBytes)
      const projection = new Uint8Array(encoded.semanticProjectionBytes)
      return yield* options.adapter.ownedTransaction((query) =>
        Effect.gen(function* () {
          const generation = yield* Effect.sync(() => globalThis.crypto.randomUUID())
          const values = [
            definition.key,
            DateTime.toEpochMillis(definition.firstTickAt),
            Duration.toMillis(definition.every),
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

/** Rotate a bounded due page; each item must still pass its own transaction fence. */
export const makeDue = (options: Options) => {
  const schedules = PostgreSqlSchema.repeatableRelation(options.mapping)
  return (input: number) =>
    Effect.gen(function* () {
      const limit = yield* Schema.decodeEffect(BatchLimit)(input).pipe(
        Effect.mapError(invalidInput)
      )
      return yield* options.adapter.ownedTransaction((query) =>
        Effect.gen(function* () {
          const now = yield* dbTime(query)
          const rows = yield* query.query(
            `WITH selected AS MATERIALIZED (
               SELECT schedule_key, selection_order FROM ${schedules}
               WHERE next_tick_at <= $1 ORDER BY selection_order, schedule_key
               LIMIT $2 FOR UPDATE SKIP LOCKED
             ), rotated AS (
               UPDATE ${schedules} AS schedule SET selection_order=DEFAULT
               FROM selected WHERE schedule.schedule_key=selected.schedule_key
               RETURNING schedule.schedule_key AS key, schedule.generation::text,
                         schedule.next_tick_at AS "nextTickAt", selected.selection_order AS previous_order
             )
             SELECT key, generation, "nextTickAt" FROM rotated ORDER BY previous_order, key`,
            [now, limit]
          )
          return yield* Schema.decodeUnknownEffect(Schema.Array(Candidate))(rows).pipe(
            Effect.mapError(invalidArtifact)
          )
        })
      )
    })
}

/** Read the schedule and its newest retained jobs from one statement snapshot. */
export const makeInspect = (options: Options) => {
  const { jobs } = PostgreSqlSchema.relations(options.mapping)
  const schedules = PostgreSqlSchema.repeatableRelation(options.mapping)
  const occurrences = PostgreSqlSchema.repeatableOccurrencesRelation(options.mapping)

  return (input: typeof Inspect.Type) =>
    Effect.gen(function* () {
      const request = yield* Schema.decodeEffect(Inspect)(input).pipe(
        Effect.mapError(invalidInput)
      )
      return yield* options.adapter.ownedTransaction((query) =>
        Effect.gen(function* () {
          const [row] = yield* query.query(
            `SELECT s.schedule_key AS key, s.first_tick_at AS "firstTickAt",
                    s.interval_millis AS every, s.next_tick_at AS "nextTickAt",
                    COALESCE((SELECT json_agg(recent ORDER BY "scheduledFor" DESC, "jobId" DESC)
                              FROM (SELECT o.job_id AS "jobId", o.schedule_key AS "scheduleKey",
                                           o.scheduled_for AS "scheduledFor", j.state
                                    FROM ${occurrences} AS o JOIN ${jobs} AS j ON j.id=o.job_id
                                    WHERE o.schedule_key=s.schedule_key
                                    ORDER BY o.scheduled_for DESC, o.job_id DESC LIMIT $2) AS recent),
                              '[]'::json) AS occurrences
             FROM ${schedules} AS s WHERE s.schedule_key=$1`,
            [request.key, request.limit]
          )
          if (row === undefined) {
            return undefined
          }
          return yield* Schema.decodeUnknownEffect(InspectionRow)(row).pipe(
            Effect.mapError(invalidArtifact)
          )
        })
      )
    })
}

/** Read the stored template under the same lock that protects the cursor. */
export const makeTick = (options: Options) => {
  const schedules = PostgreSqlSchema.repeatableRelation(options.mapping)
  const occurrences = PostgreSqlSchema.repeatableOccurrencesRelation(options.mapping)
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
        yield* query.query(
          `INSERT INTO ${occurrences} (job_id, schedule_key, scheduled_for) VALUES ($1,$2,$3)`,
          [enqueued.jobId, candidate.key, plan.scheduledAt]
        )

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
