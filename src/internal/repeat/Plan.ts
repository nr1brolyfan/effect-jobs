import { Cron, DateTime, Result, Schema } from "effect"
import * as Contract from "../../JobContract.js"
import { JobId } from "../../JobId.js"
import { JobAddress, OperationName, SlotName } from "../../JobIdentity.js"
import {
  EpochMillis,
  JobPolicy,
  maximumMillis,
  PersistedJobPolicy
} from "../../JobPolicy.js"
import { JobRepeatError, Outcome, type Status } from "../../JobRepeat.js"
import { bytesEqual } from "../codec/CanonicalJson.js"
import { name } from "../ProducerDeclaration.js"

export const invalid = () =>
  new JobRepeatError({ reason: "invalid-input", commitKnowledge: "NotCommitted" })
export const corrupt = () =>
  new JobRepeatError({ reason: "invalid-definition", commitKnowledge: "NotCommitted" })
export const conflict = () =>
  new JobRepeatError({ reason: "revision-conflict", commitKnowledge: "NotCommitted" })
export const collision = () =>
  new JobRepeatError({ reason: "identity-conflict", commitKnowledge: "NotCommitted" })
export const incompatible = () =>
  new JobRepeatError({ reason: "incompatible-policy", commitKnowledge: "NotCommitted" })
export const strict = { onExcessProperty: "error" } as const
export const key = name(128)
export const identity = Schema.Struct({
  key,
  revision: Schema.Int.pipe(
    Schema.check(Schema.isBetween({ minimum: 1, maximum: 2_147_483_647 }))
  )
})
export type Candidate = typeof Candidate.Type
export const Candidate = Schema.Struct({ ...identity.fields, next_at: EpochMillis })
export type Row = typeof Row.Type
export const Row = Schema.Struct({
  ...identity.fields,
  next_at: EpochMillis.pipe(Schema.NullOr),
  definition: Schema.String.pipe(Schema.NullOr)
}).pipe(
  Schema.check(
    Schema.makeFilter((row) => row.definition !== null || row.next_at === null)
  )
)
export const decodeRow = Schema.decodeUnknownResult(Row)
export const decodePage = Schema.decodeUnknownResult(Schema.Array(Candidate))
export const decodeWake = Schema.decodeUnknownResult(
  Schema.Struct({ next_at: EpochMillis.pipe(Schema.NullOr) })
)

export const expression = Schema.String.pipe(
  Schema.check(
    Schema.isMaxLength(256),
    Schema.makeFilter((value) => value.trim().split(/\s+/u).length === 5)
  )
)
export const zone = Schema.String.pipe(
  Schema.check(Schema.isMinLength(1), Schema.isMaxLength(128))
)
export type Cadence = typeof Cadence.Type
export const Cadence = Schema.Union([
  Schema.Struct({ every: EpochMillis, firstAt: EpochMillis.pipe(Schema.NullOr) }),
  Schema.Struct({ cron: expression, timeZone: zone })
])
const bytes = (max: number) =>
  Schema.Uint8ArrayFromBase64.pipe(
    Schema.check(Schema.makeFilter((value) => value.length > 0 && value.length <= max))
  )
type Definition = typeof Definition.Type
const Definition = Schema.Struct({
  cadence: Cadence,
  operation: OperationName,
  slot: SlotName,
  catalog: JobAddress,
  policy: PersistedJobPolicy,
  encoded: Schema.Struct({
    formatVersion: Schema.Literal(Contract.jobPayloadFormatVersion),
    payloadBytes: bytes(Contract.maximumJobPayloadBytes),
    semanticProjectionBytes: bytes(Contract.maximumJobSemanticProjectionBytes)
  })
})
const codec = Schema.fromJsonString(Definition)
const encode = Schema.encodeResult(codec, strict)
const decode = Schema.decodeResult(codec, strict)
const sameCadence = Schema.toEquivalence(Cadence)
const sameDefinition = (a: Definition, b: Definition) =>
  sameCadence(a.cadence, b.cadence) &&
  a.operation === b.operation &&
  a.slot === b.slot &&
  Schema.toEquivalence(JobAddress)(a.catalog, b.catalog) &&
  Schema.toEquivalence(JobPolicy)(a.policy, b.policy) &&
  bytesEqual(a.encoded.semanticProjectionBytes, b.encoded.semanticProjectionBytes)

type Calendar = Extract<Cadence, { cron: string }>

// Cron.next/prev search in wall-clock order, which can differ from instant
// order near a forward jump. Inside the affected window, merge normal matches
// with skipped times shifted by the gap. Coincident matches are one instant.
const calendarSlots = (rule: Calendar, now: number, due: boolean) => {
  const cron = Cron.parseUnsafe(rule.cron, rule.timeZone, { onDstOverlap: "earlier" })
  let next = Cron.next(cron, now).getTime()
  let at = due ? Cron.prev(cron, now + 1).getTime() : now
  if (rule.timeZone === "UTC") {
    return { at, next }
  }
  const offset = (instant: number) =>
    DateTime.zonedOffset(DateTime.makeZonedUnsafe(instant, { timeZone: rule.timeZone }))
  let checkedUntil = -Infinity
  for (const instant of [at, now, next]) {
    if (instant < checkedUntil) {
      continue
    }
    const before = offset(instant - 86_400_000)
    const after = offset(instant)
    const jump = after - before
    if (jump <= 0 || offset(instant - jump) !== before) {
      continue
    }
    // Locate the transition in a single jump, independent of downtime.
    let low = instant - jump
    let start = instant
    while (start - low > 1) {
      const mid = Math.floor((low + start) / 2)
      if (offset(mid) === before) {
        low = mid
      } else {
        start = mid
      }
    }
    const end = start + jump
    checkedUntil = end
    for (const zone of [before, after]) {
      const fixed = Cron.parseUnsafe(rule.cron, DateTime.zoneMakeOffset(zone))
      if (now < end && next >= start) {
        const upcoming = Cron.next(fixed, Math.max(now, start - 1)).getTime()
        if (upcoming < end) {
          next = Math.min(next, upcoming)
        }
      }
      if (due && now >= start && at < end) {
        const previous = Cron.prev(fixed, Math.min(now + 1, end)).getTime()
        if (previous >= start) {
          at = Math.max(at, previous)
        }
      }
    }
  }
  return { at, next }
}

// Cron.next and prev are strict. Always supply an instant and explicit zone;
// never let the host's clock or local timezone determine a slot.
const calendar = (rule: Calendar, now: number, due: boolean) =>
  Result.try({
    try: () => {
      const { at, next } = calendarSlots(rule, now, due)
      if (
        !Number.isSafeInteger(next) ||
        next <= now ||
        !Number.isSafeInteger(at) ||
        at > now
      ) {
        throw invalid()
      }
      return { at, next: next > maximumMillis ? null : next }
    },
    catch: invalid
  })

export const first = (rule: Cadence, now: number) =>
  Result.gen(function* () {
    const at =
      "every" in rule
        ? (rule.firstAt ?? now + rule.every)
        : (yield* calendar(rule, now, false)).next
    if (at === null || at > maximumMillis) {
      return yield* Result.fail(invalid())
    }
    return at
  })

export const advance = (rule: Cadence, cursor: number, now: number) =>
  Result.gen(function* () {
    if (now < cursor) {
      return yield* Result.fail(corrupt())
    }
    if ("every" in rule) {
      const at = now - ((now - cursor) % rule.every)
      const next = at + rule.every
      return { at, next: next > maximumMillis ? null : next }
    }
    const slot = yield* Result.mapError(calendar(rule, now, true), corrupt)
    if (slot.at < cursor) {
      return yield* Result.fail(corrupt())
    }
    return slot
  })

export const status = (row: Row): Status => ({
  key: row.key,
  revision: row.revision,
  state:
    row.definition === null ? "Cancelled" : row.next_at === null ? "Exhausted" : "Active",
  nextAt: row.next_at === null ? null : DateTime.makeUnsafe(row.next_at)
})

/** Evaluated synchronously under the schedule lock. No I/O or user callbacks. */
export interface Change<A> {
  readonly value: A
  readonly save?: Row
  readonly publication?: {
    readonly jobId: JobId
    readonly prepared: Contract.PreparedJob
  }
}
export type Decide<A> = (
  row: Row | null,
  now: number
) => Result.Result<Change<A>, JobRepeatError>

export const register =
  (
    id: typeof identity.Type,
    cadence: Cadence,
    job: Contract.PreparedJob,
    budget: number
  ): Decide<Status> =>
  (row, now) =>
    Result.gen(function* () {
      if (
        row &&
        (row.revision > id.revision ||
          (row.revision === id.revision && row.definition === null))
      ) {
        return yield* Result.fail(conflict())
      }
      const definition: Definition = {
        cadence,
        operation: job.producer.operation,
        slot: job.producer.slot,
        catalog: job.catalog,
        policy: job.policy,
        encoded: job.encoded
      }
      const prior =
        row?.definition == null
          ? null
          : yield* Result.mapError(decode(row.definition), corrupt)
      if (row && row.revision === id.revision) {
        if (!prior || !sameDefinition(prior, definition)) {
          return yield* Result.fail(conflict())
        }
        return { value: status(row) }
      }
      if (
        job.policy.leaseDurationMillis - job.policy.attemptTimeoutMillis < budget ||
        job.policy.leaseDurationMillis > maximumMillis - now
      ) {
        return yield* Result.fail(incompatible())
      }
      const next_at =
        row && prior && sameCadence(prior.cadence, cadence)
          ? row.next_at
          : yield* first(cadence, now)
      const save = {
        key: id.key,
        revision: id.revision,
        next_at,
        definition: yield* Result.mapError(encode(definition), invalid)
      }
      return { value: status(save), save }
    })

export const cancel =
  (id: typeof identity.Type): Decide<Status> =>
  (row) =>
    Result.gen(function* () {
      if (!row || row.revision !== id.revision) {
        return yield* Result.fail(conflict())
      }
      const save = { ...row, definition: null, next_at: null }
      return { value: status(save), save }
    })

export const publish =
  (candidate: Candidate): Decide<Outcome> =>
  (row, now) =>
    Result.gen(function* () {
      const id = { key: candidate.key, revision: candidate.revision }
      if (
        !row ||
        row.revision !== id.revision ||
        row.next_at !== candidate.next_at ||
        now < candidate.next_at ||
        row.definition === null
      ) {
        return { value: Outcome.Skipped(id) }
      }
      const definition = yield* Result.mapError(decode(row.definition), corrupt)
      const slot = yield* advance(definition.cadence, candidate.next_at, now)
      const jobId = yield* Result.mapError(
        Schema.decodeResult(JobId)(crypto.randomUUID()),
        corrupt
      )
      const prepared = {
        producer: {
          operation: definition.operation,
          slot: definition.slot,
          operationId: `repeat:${id.key}:${id.revision}:${slot.at}`
        },
        catalog: definition.catalog,
        policy: definition.policy,
        encoded: definition.encoded,
        availableAt: slot.at
      }
      return {
        value: Outcome.Enqueued({
          ...id,
          jobId,
          scheduledFor: DateTime.makeUnsafe(slot.at)
        }),
        save: { ...row, next_at: slot.next },
        publication: { jobId, prepared }
      }
    })
