/** Durable production of ordinary jobs. The host owns wakeups and worker execution. */
import { Context, Data, DateTime, Schema, type Duration, type Effect } from "effect"
import { EpochMillis } from "./JobPolicy.js"
import type { InvalidJobInput, JobPayloadCodecError } from "./JobContract.js"
import type { JobId } from "./JobId.js"
import type { InvalidOperationId } from "./JobIdentity.js"
import type { Bindings, Input, JobProducer } from "./JobProducer.js"

/** One store-wide key. Increase revision to replace a definition or resume after cancellation. */
export interface Identity {
  readonly key: string
  readonly revision: number
}

/** Intervals default to one period after registration. Five-field Effect cron defaults to UTC. */
export type Options = Identity &
  (
    | {
        readonly every: Duration.Duration
        readonly firstAt?: DateTime.Utc
        readonly cron?: never
        readonly timeZone?: never
      }
    | {
        readonly cron: string
        readonly timeZone?: string
        readonly every?: never
        readonly firstAt?: never
      }
  )

/** Slot, route, payload and optional policy. The scheduler owns identity and availability. */
export type Template<
  D extends Bindings,
  K extends keyof D & string = keyof D & string
> = {
  [S in K]: Omit<Input<D, S>, "operationId" | "availableAt"> & {
    readonly operationId?: never
    readonly availableAt?: never
  }
}[K]

/** Schedule metadata only. No encoded payloads, private keys or provider diagnostics. */
export interface Status extends Identity {
  readonly state: "Active" | "Cancelled" | "Exhausted"
  readonly nextAt: DateTime.Utc | null
}

/** Read the nominal slot from a handler's producer operation ID. This is metadata,
 * not proof of origin: reserve `repeat:` for the scheduler on participating producers. */
export const occurrence = (
  operationId: string
): (Identity & { readonly scheduledFor: DateTime.Utc }) | null => {
  const parts =
    /^repeat:([a-z][a-z0-9.-]{0,127}):([1-9][0-9]{0,9}):([1-9][0-9]{0,14})$/u.exec(
      operationId
    )
  if (!parts) {
    return null
  }
  const revision = Number(parts[2])
  const at = Number(parts[3])
  return revision <= 2_147_483_647 && Schema.is(EpochMillis)(at)
    ? { key: parts[1]!, revision, scheduledFor: DateTime.makeUnsafe(at) }
    : null
}

/** A missing acknowledgement is not proof of rollback. Observe durable state before retrying. */
export class JobRepeatError extends Data.TaggedError("JobRepeatError")<{
  readonly reason:
    | "invalid-input"
    | "active-transaction"
    | "invalid-definition"
    | "revision-conflict"
    | "incompatible-policy"
    | "identity-conflict"
    | "unavailable"
  readonly commitKnowledge: "NotCommitted" | "Unknown"
}> {}

/** Each selected key settles independently. Superseded candidates enqueue nothing. */
export type Outcome = Data.TaggedEnum<{
  Enqueued: Identity & { readonly scheduledFor: DateTime.Utc; readonly jobId: JobId }
  Skipped: Identity
  Failed: Identity & { readonly error: JobRepeatError }
}>
/** Constructors and matchers for one bounded sweep. */
export const Outcome = Data.taggedEnum<Outcome>()

/** Configure once per store or invocation. No operation starts a background task. */
export interface Service {
  /** Prepare through the producer codec. Identical registration preserves cursor and bytes. */
  readonly register: <D extends Bindings, const K extends keyof D & string>(
    producer: JobProducer<string, D>,
    options: Options,
    template: Template<NoInfer<D>, K> & { readonly slot: K }
  ) => Effect.Effect<
    Status,
    JobRepeatError | InvalidJobInput | InvalidOperationId | JobPayloadCodecError,
    D[K]["job"]["payload"]["EncodingServices"]
  >
  /** Cancel exactly this revision, leaving a fence against stale registration. Existing jobs remain. */
  readonly cancel: (identity: Identity) => Effect.Effect<Status, JobRepeatError>
  /** Read the current revision, including cancelled schedules. */
  readonly inspect: (key: string) => Effect.Effect<Status | null, JobRepeatError>
  /** Read the earliest schedule cursor and storage time. This hint excludes already enqueued jobs. */
  readonly observe: Effect.Effect<
    { readonly observedAt: DateTime.Utc; readonly nextAt: DateTime.Utc | null },
    JobRepeatError
  >
  /** Select 1–500 due schedules. Coalesce each to its latest due instant; never run handlers. */
  readonly tick: (options: {
    readonly limit: number
  }) => Effect.Effect<ReadonlyArray<Outcome>, JobRepeatError>
}

/** Optional service for applications that inject a scheduler through a Layer. */
export class JobRepeat extends Context.Service<JobRepeat, Service>()(
  "effect-jobs/JobRepeat"
) {}
