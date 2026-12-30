import { Cause, Effect, Equal, Exit, Match } from "effect"
import * as Diagnostics from "../core/Diagnostics.js"
import { Conflict, type ChangeError, StorageError, TransactionRequired } from "../core/Errors.js"
import type * as Model from "../core/Model.js"
import * as Operation from "../core/Operation.js"
import type * as Store from "../core/Store.js"
import * as Telemetry from "../core/Telemetry.js"
import * as Commands from "./Commands.js"
import * as Queries from "./Queries.js"
import type * as Records from "./Records.js"
import * as Triggers from "./Triggers.js"

/**
 * Persist a business refusal only after a confirmed savepoint rollback. A lost
 * session, interruption or defect must abort the receipt transaction as well.
 */
const rejected = (cause: Cause.Cause<ChangeError>) => {
  const reason = cause.reasons[0]

  if (cause.reasons.length !== 1 || !reason || !Cause.isFailReason(reason)) {
    return Effect.failCause(
      Cause.map(cause, (error) =>
        error instanceof StorageError || error instanceof TransactionRequired ? error : Queries.writeError()
      )
    )
  }

  return Match.value(reason.error).pipe(
    Match.tag("NotFound", () => Effect.succeed("NotFound" as const)),
    Match.tag("Conflict", (error) =>
      Effect.succeed(error.reason === "revision" ? ("RevisionConflict" as const) : ("StateConflict" as const))
    ),
    Match.tag("Invalid", () => Effect.succeed("InvalidSchedule" as const)),
    Match.tag("StorageError", "TransactionRequired", Effect.fail<Store.OperationError>),
    Match.exhaustive
  )
}

export const make = (
  storage: Records.Storage
): Pick<Store.Service, "operate" | "history" | "receipt" | "isPaused" | "diagnostics"> => {
  const { client, queries: q } = storage

  const apply = Effect.fnUntraced(function* (
    request: Operation.Request
  ): Effect.fn.Return<Operation.Receipt, Store.OperationError | Conflict> {
    // Unique reservation first. A concurrent duplicate waits for the winner's
    // commit and reads its original outcome, even after the job was purged.
    if (!(yield* q.reserve(request))) {
      const previous = yield* q.receipt(request.key)

      if (!previous) {
        return yield* Queries.corrupt()
      }

      if (!Equal.equals(request, previous.request)) {
        return yield* new Conflict({ reason: "key" })
      }

      return previous
    }

    const command = Operation.command(request)
    let result: Model.Status | null = null
    let outcome: Operation.Receipt["outcome"] = "Applied"

    if (command === null) {
      const paused = request.action === "PauseQueue"
      yield* q.pause(request.target, paused)

      if (!paused) {
        yield* client.wake(yield* Queries.now)
      }
    } else {
      const action =
        typeof command === "string"
          ? Effect.as(Triggers.control(storage, request.target, command), null)
          : Commands.change(storage, request.target, command, request.revision)

      const attempt = yield* Effect.exit(client.transaction(action))

      if (Exit.isFailure(attempt)) {
        outcome = yield* rejected(attempt.cause)
      } else {
        result = attempt.value
      }
    }

    const receipt = { request, outcome, result, observedAt: yield* Queries.now }

    if (!(yield* q.record(receipt))) {
      return yield* Queries.writeError()
    }

    return receipt
  })

  return {
    diagnostics: (options) =>
      client.standalone(
        Effect.gen(function* () {
          const limit = options.limit ?? 100
          const now = yield* Queries.now
          const samples = yield* q.sample(options.after ?? 0, limit + 1, options.queue)

          return Diagnostics.summarize(now, samples, limit, options.supported)
        })
      ),
    operate: (request) =>
      client.transaction(apply(request)).pipe(
        Effect.tap((receipt) =>
          Effect.annotateCurrentSpan({ "job.action": request.action, "job.outcome": receipt.outcome })
        ),
        Telemetry.observe("Jobs.operate")
      ),
    receipt: (key) => client.standalone(q.receipt(key)),
    isPaused: (queue) => client.standalone(q.isPaused(queue)),
    history: (target, after) =>
      client.standalone(
        q.history(target, after, 101).pipe(
          Effect.map((entries) => ({
            items: entries.slice(0, 100).map((entry) => entry.body),
            next: entries.length > 100 ? (entries[99]?.sequence ?? null) : null
          }))
        )
      )
  }
}
