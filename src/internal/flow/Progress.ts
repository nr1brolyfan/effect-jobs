import { Data, Option, Result, Schema } from "effect"
import { FailureCode } from "../../FailureCode.js"
import type { JoinPolicy } from "../../JobFlow.js"
import type { ChildBindings } from "./Plan.js"
import { ChildName, childOperation, maximumChildren } from "./Plan.js"
import { JobId } from "../../JobId.js"
import { JobName, JobVersion, QueueName } from "../../JobIdentity.js"
import { Counter, JobState } from "../../JobLifecycle.js"
import { EpochMillis } from "../../JobPolicy.js"

const Phase = Schema.Literals(["FanOut", "WaitingChildren", "Collect", "JoinFailed"])
const RootState = Schema.Union([JobState, Schema.Literal("WaitingChildren")])
const Outcome = Schema.Literals(["Completed", "Dead", "Isolated", "Cancelled"])
const Root = Schema.Struct({
  phase: Phase,
  state: RootState,
  availableAt: EpochMillis,
  updatedAt: EpochMillis
})
const Child = Schema.Struct({
  alias: ChildName,
  key: ChildName,
  ordinal: Counter,
  name: JobName,
  version: JobVersion,
  queue: QueueName,
  operation: Schema.Literal(childOperation),
  operationId: JobId,
  state: JobState,
  outcome: Outcome.pipe(Schema.NullOr),
  availableAt: EpochMillis,
  finalizedAttempts: Counter,
  failureCode: FailureCode.pipe(Schema.NullOr),
  resultRequired: Schema.Literals([0, 1])
})
const decodeRoot = Schema.decodeUnknownResult(Root)
const decodeChild = Schema.decodeUnknownResult(Child)

/** One child's live lifecycle metadata in plan order, without its payload or result.
 * @category models
 */
export interface ChildProgress {
  readonly alias: string
  readonly key: string
  readonly state: typeof JobState.Type
  readonly finalizedAttempts: number
  readonly retryAt: number | null
  readonly failureCode: FailureCode | null
}

/** One bounded storage snapshot. The root phase is distinct from its job state.
 * @category models
 */
export interface FlowProgress {
  readonly phase: typeof Phase.Type
  readonly state: typeof RootState.Type
  readonly updatedAt: number
  readonly retryAt: number | null
  readonly total: number
  readonly settled: number
  readonly children: ReadonlyArray<ChildProgress>
}

/** Inspection failed without exposing raw storage errors or input values.
 * @category errors
 */
export class FlowProgressReadError extends Data.TaggedError("FlowProgressReadError")<{
  readonly reason: "invalid-request" | "invalid-artifact" | "unavailable"
}> {}

const invalidArtifact = () => new FlowProgressReadError({ reason: "invalid-artifact" })

export const readProgress = (
  rows: ReadonlyArray<Record<string, unknown>>,
  id: JobId,
  bindings: ChildBindings,
  join: JoinPolicy
): Result.Result<Option.Option<FlowProgress>, FlowProgressReadError> =>
  Result.gen(function* () {
    const first = rows[0]
    if (first === undefined) {
      return Option.none()
    }
    if (rows.length > maximumChildren) {
      return yield* Result.fail(invalidArtifact())
    }
    const root = yield* decodeRoot(first.root).pipe(Result.mapError(invalidArtifact))
    const members = first.child === null && rows.length === 1 ? [] : rows
    let settled = 0
    let failed = false
    const children: Array<ChildProgress> = []
    for (const row of members) {
      const child = yield* decodeChild(row.child).pipe(Result.mapError(invalidArtifact))
      const binding = Object.hasOwn(bindings, child.alias)
        ? bindings[child.alias]
        : undefined
      if (
        binding === undefined ||
        child.operationId !== id ||
        child.ordinal !== children.length ||
        child.queue !== binding.queue.name ||
        child.name !== binding.job.name ||
        child.version !== binding.job.version ||
        (child.resultRequired === 1) !== (binding.result !== undefined) ||
        child.outcome !== (Schema.is(Outcome)(child.state) ? child.state : null)
      ) {
        return yield* Result.fail(invalidArtifact())
      }
      if (child.outcome !== null) {
        settled++
        failed ||= child.outcome !== "Completed"
      }
      children.push({
        alias: child.alias,
        key: child.key,
        state: child.state,
        finalizedAttempts: child.finalizedAttempts,
        retryAt: child.state === "RetryScheduled" ? child.availableAt : null,
        failureCode: child.failureCode
      })
    }
    const joinFailed = join === "allSucceeded" && failed
    if (
      (root.phase === "WaitingChildren") !== (root.state === "WaitingChildren") ||
      (root.phase === "FanOut" && children.length !== 0) ||
      (root.phase === "WaitingChildren" && settled === children.length) ||
      (root.phase === "Collect" && (settled !== children.length || joinFailed)) ||
      (root.phase === "JoinFailed" &&
        (settled !== children.length || !joinFailed || root.state !== "Dead"))
    ) {
      return yield* Result.fail(invalidArtifact())
    }
    return Option.some({
      phase: root.phase,
      state: root.state,
      updatedAt: root.updatedAt,
      retryAt: root.state === "RetryScheduled" ? root.availableAt : null,
      total: children.length,
      settled,
      children
    })
  })
