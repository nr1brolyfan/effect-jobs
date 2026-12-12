import { Cause, DateTime, Effect, Result, Schema, type Duration } from "effect"
import { BatchLimit } from "../../JobLifecycle.js"
import { EpochMillis } from "../../JobPolicy.js"
import type { Bindings, Input, JobProducer } from "../../JobProducer.js"
import {
  JobRepeatError,
  Outcome,
  type Options,
  type Service,
  type Template
} from "../../JobRepeat.js"
import { commitEvidence } from "../CommitKnowledge.js"
import { prepareFor } from "../PrepareJob.js"
import { durationMillis } from "../policy/Retry.js"
import { JobInstant } from "../Time.js"
import * as Plan from "./Plan.js"

export interface Store {
  readonly transact: <A>(
    key: string,
    create: boolean,
    decide: Plan.Decide<A>
  ) => Effect.Effect<A, JobRepeatError>
  readonly select: (
    limit: number
  ) => Effect.Effect<ReadonlyArray<Plan.Candidate>, JobRepeatError>
  readonly observe: Service["observe"]
}

export const safe = <A, E>(
  effect: Effect.Effect<A, E>,
  classify?: (error: E) => JobRepeatError | undefined
) =>
  effect.pipe(
    Effect.catchCause((cause) =>
      Effect.failCause(
        Cause.map(cause, (error) => {
          if (error instanceof JobRepeatError) {
            return error
          }
          return (
            classify?.(error) ??
            new JobRepeatError({
              reason: "unavailable",
              commitKnowledge: commitEvidence(error).commitKnowledge ?? "Unknown"
            })
          )
        })
      )
    )
  )

const decodeOptions = Schema.decodeUnknownResult(
  Schema.Union([
    Schema.Struct({
      ...Plan.identity.fields,
      every: Schema.Duration,
      firstAt: JobInstant.pipe(Schema.optionalKey)
    }),
    Schema.Struct({
      ...Plan.identity.fields,
      cron: Plan.expression,
      timeZone: Plan.zone.pipe(Schema.optionalKey)
    })
  ]),
  Plan.strict
)
const decodeTick = Schema.decodeUnknownResult(
  Schema.Struct({ limit: BatchLimit }),
  Plan.strict
)
// Status and Options are both valid identities. Project just the revision fence.
const decodeIdentity = Schema.decodeUnknownResult(Plan.identity)

export const make = (store: Store, budget: number): Service => ({
  register: <D extends Bindings, const K extends keyof D & string>(
    producer: JobProducer<string, D>,
    options: Options,
    template: Template<D, K> & { readonly slot: K }
  ) =>
    Effect.gen(function* () {
      const config = yield* Effect.fromResult(
        Result.mapError(decodeOptions(options), Plan.invalid)
      )
      if (
        !template ||
        typeof template !== "object" ||
        "operationId" in template ||
        "availableAt" in template
      ) {
        return yield* Plan.invalid()
      }
      const cadence =
        "every" in config
          ? {
              every: durationMillis(config.every),
              firstAt:
                config.firstAt === undefined
                  ? null
                  : DateTime.toEpochMillis(config.firstAt)
            }
          : {
              cron: config.cron.trim().replace(/\s+/gu, " "),
              timeZone: config.timeZone ?? "UTC"
            }
      if (!Schema.is(Plan.Cadence)(cadence)) {
        return yield* Plan.invalid()
      }
      // Nothing from this provisional identity is persisted. The occurrence owns its ID.
      const input: Input<D, K> & { readonly slot: K } = {
        ...template,
        operationId: config.key
      }
      const job = yield* prepareFor(producer.operation, producer.slots)(input)
      return yield* store.transact(
        config.key,
        true,
        Plan.register(config, cadence, job, budget)
      )
    }),
  cancel: (input) =>
    Effect.gen(function* () {
      const id = yield* Effect.fromResult(
        Result.mapError(decodeIdentity(input), Plan.invalid)
      )
      return yield* store.transact(id.key, false, Plan.cancel(id))
    }),
  inspect: (key) =>
    Effect.suspend(() =>
      Schema.is(Plan.key)(key)
        ? store.transact(key, false, (row) =>
            Result.succeed({ value: row ? Plan.status(row) : null })
          )
        : Effect.fail(Plan.invalid())
    ),
  observe: store.observe,
  tick: (options) =>
    Effect.gen(function* () {
      const request = yield* Effect.fromResult(
        Result.mapError(decodeTick(options), Plan.invalid)
      )
      const page = yield* store.select(request.limit)
      return yield* Effect.forEach(
        page,
        (candidate) =>
          store.transact(candidate.key, false, Plan.publish(candidate)).pipe(
            Effect.catchCause((cause) => {
              // A query failure can be followed by an unacknowledged rollback.
              // Never recover a mixed cause containing a defect or interruption.
              let error: JobRepeatError | undefined
              for (const reason of cause.reasons) {
                if (!Cause.isFailReason(reason)) {
                  return Effect.failCause(cause)
                }
                if (!error || reason.error.commitKnowledge === "Unknown") {
                  error = reason.error
                }
              }
              return error
                ? Effect.succeed(
                    Outcome.Failed({
                      key: candidate.key,
                      revision: candidate.revision,
                      error
                    })
                  )
                : Effect.failCause(cause)
            })
          ),
        { concurrency: 1 }
      )
    })
})

export const wake = (now: number, row: unknown) =>
  Result.gen(function* () {
    const cursor = yield* Result.mapError(Plan.decodeWake(row), Plan.corrupt)
    return {
      observedAt: DateTime.makeUnsafe(now),
      nextAt: cursor.next_at === null ? null : DateTime.makeUnsafe(cursor.next_at)
    }
  })

export const budgetMillis = (budget: Duration.Duration) => {
  const value = durationMillis(budget)
  return Schema.is(EpochMillis)(value)
    ? Effect.succeed(value)
    : Effect.fail(Plan.invalid())
}
