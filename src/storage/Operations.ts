import * as Array from "effect/Array"
import * as Boolean from "effect/Boolean"
import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Equal from "effect/Equal"
import * as Match from "effect/Match"
import * as Option from "effect/Option"
import * as Diagnostics from "../core/Diagnostics.ts"
import { Conflict, type ChangeError, StorageError, TransactionRequired } from "../core/Errors.ts"
import * as Operation from "../core/Operation.ts"
import type * as Store from "../core/Store.ts"
import * as Telemetry from "../core/Telemetry.ts"
import * as Commands from "./Commands.ts"
import * as Queries from "./Queries.ts"
import type * as Records from "./Records.ts"
import * as Triggers from "./Triggers.ts"

/**
 * Persist a business refusal only after a confirmed savepoint rollback. A lost
 * session, interruption or defect must abort the receipt transaction as well.
 */
const rejected = (cause: Cause.Cause<ChangeError>) => {
  return Array.head(cause.reasons).pipe(
    Option.filter(() => cause.reasons.length === 1),
    Option.filter(Cause.isFailReason),
    Option.match({
      onNone: () =>
        Effect.failCause(
          Cause.map(cause, (error) =>
            Match.value(error).pipe(
              Match.whenOr(
                Match.instanceOf(StorageError),
                Match.instanceOf(TransactionRequired),
                (failure) => failure
              ),
              Match.orElse(Queries.writeError)
            )
          )
        ),
      onSome: (reason) =>
        Match.value(reason.error).pipe(
          Match.tag("NotFound", () => Effect.succeed("NotFound" as const)),
          Match.tag("Conflict", (error) =>
            Effect.succeed(
              Boolean.match(error.reason === "revision", {
                onTrue: () => "RevisionConflict" as const,
                onFalse: () => "StateConflict" as const
              })
            )
          ),
          Match.tag("Invalid", () => Effect.succeed("InvalidSchedule" as const)),
          Match.tag("StorageError", "TransactionRequired", Effect.fail<Store.OperationError>),
          Match.exhaustive
        )
    })
  )
}

export const make = (
  storage: Records.Storage
): Pick<Store.Service, "operate" | "history" | "receipt" | "isPaused" | "diagnostics"> => {
  const { client, queries: q } = storage

  const execute = Effect.fnUntraced(function* (request: Operation.Request) {
    const command = Operation.command(request)

    return yield* Match.value(command).pipe(
      Match.when(
        Match.is("PauseQueue", "ResumeQueue"),
        Effect.fnUntraced(function* (action) {
          const paused = action === "PauseQueue"
          yield* q.pause(request.target, paused)

          yield* Effect.flatMap(Queries.now, (now) => client.wake(now)).pipe(
            Effect.when(Effect.succeed(!paused))
          )

          return { outcome: "Applied" as const, result: null }
        })
      ),
      Match.orElse((change) => {
        const action: Effect.Effect<Operation.Receipt["result"], ChangeError> = Match.value(change).pipe(
          Match.when(Match.string, (control) =>
            Effect.as(Triggers.control(storage, request.target, control), null)
          ),
          Match.orElse((job) => Commands.changeRun(storage, request.target, job, request.revision))
        )

        return client.transaction(action).pipe(
          Effect.matchCauseEffect({
            onFailure: (cause) => Effect.map(rejected(cause), (outcome) => ({ outcome, result: null })),
            onSuccess: (result) => Effect.succeed({ outcome: "Applied" as const, result })
          })
        )
      })
    )
  })

  const apply = Effect.fnUntraced(function* (
    request: Operation.Request
  ): Effect.fn.Return<Operation.Receipt, Store.OperationError | Conflict> {
    // Unique reservation first. A concurrent duplicate waits for the winner's
    // commit and reads its original outcome, even after the job was purged.
    const reserved = yield* q.reserve(request)

    return yield* Boolean.match(reserved, {
      onFalse: () =>
        q.receipt(request.key).pipe(
          Effect.filterOrFail((previous) => previous !== undefined, Queries.corrupt),
          Effect.filterOrFail(
            (previous) => Equal.equals(request, previous.request),
            () => new Conflict({ reason: "key" })
          )
        ),
      onTrue: () =>
        Effect.gen(function* () {
          const { outcome, result } = yield* execute(request)
          const receipt = { request, outcome, result, observedAt: yield* Queries.now }
          yield* q.record(receipt).pipe(Effect.filterOrFail((recorded) => recorded, Queries.writeError))

          return receipt
        })
    })
  })

  const diagnostics: Store.Service["diagnostics"] = (options) =>
    client.standalone(
      Effect.gen(function* () {
        const limit = options.limit ?? 100
        const now = yield* Queries.now
        const samples = yield* q.sample(options.after ?? 0, limit + 1, options.queue)

        return Diagnostics.summarize(now, samples, limit, options.supported)
      })
    )

  const operate: Store.Service["operate"] = (request) =>
    client.transaction(apply(request)).pipe(
      Effect.tap((receipt) =>
        Effect.annotateCurrentSpan({ "job.action": request.action, "job.outcome": receipt.outcome })
      ),
      Telemetry.observe("Jobs.operate")
    )

  const receipt: Store.Service["receipt"] = (key) => client.standalone(q.receipt(key))

  const isPaused: Store.Service["isPaused"] = (queue) => client.standalone(q.isPaused(queue))

  const history: Store.Service["history"] = (target, after) =>
    client.standalone(
      q.history(target, after, 101).pipe(
        Effect.map((entries) => ({
          items: Array.map(Array.take(entries, 100), (entry) => entry.body),
          next: Boolean.match(entries.length > 100, {
            onTrue: () => entries[99]?.sequence ?? null,
            onFalse: () => null
          })
        }))
      )
    )

  return {
    diagnostics,
    operate,
    receipt,
    isPaused,
    history
  }
}
