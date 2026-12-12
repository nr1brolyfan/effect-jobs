import { observe, trackExecution } from "../../JobTelemetry.js"
import { Effect, Fiber, FiberSet, Semaphore } from "effect"
import { JobPolicyIncompatible } from "../../JobContract.js"
import { JobWorker } from "../../JobWorker.js"
import { WorkerCapability } from "./Capability.js"
import { DrainResult } from "./Results.js"
import type { QueueRun } from "./QueueRun.js"
import type { DispatchResult } from "./Capability.js"

export interface DrainOptions {
  readonly recover?: boolean
  /** Polling owns these executions independently of its interrupted claim loops. */
  readonly executions?: FiberSet.FiberSet<void, never>
  /** Internal deterministic shutdown hook; never a public polling option. */
  readonly beforeExecutionBoundary?: Effect.Effect<void>
}

export const drainWithOptions = (consumer: QueueRun, options: DrainOptions = {}) =>
  Effect.gen(function* () {
    const worker = yield* JobWorker
    const runtime = worker[WorkerCapability]
    yield* runtime.ready(consumer.queue.name)
    const permits = yield* runtime.permits(consumer)
    const recovery = yield* (
      options.recover === false
        ? Effect.succeed(0)
        : runtime.recover(consumer.queue.name, consumer.recoveryLimitPerRun)
    ).pipe(Effect.result)
    if (recovery._tag === "Failure") {
      const { recovered, commitKnowledge } = recovery.failure
      return DrainResult.Backoff({
        phase: "recovery",
        claimed: 0,
        recovered,
        ...(commitKnowledge === undefined ? {} : { commitKnowledge })
      })
    }
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const executions: Array<Fiber.Fiber<void>> = []
        let claimed = 0
        const install = (
          started: Extract<DispatchResult, { readonly _tag: "Started" }>,
          restore: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
        ) =>
          Effect.gen(function* () {
            yield* restore(options.beforeExecutionBoundary ?? Effect.void).pipe(
              Effect.onInterrupt(() => started.release)
            )
            const fiber = yield* restore(started.execution).pipe(
              trackExecution,
              Effect.ensuring(Semaphore.release(permits, 1)),
              options.executions === undefined
                ? Effect.forkScoped
                : FiberSet.run(options.executions)
            )
            executions.push(fiber)
          })
        let terminal:
          | "Empty"
          | "Limit"
          | "Contended"
          | "Unresolved"
          | "Failed"
          | "JobPolicyIncompatible" = "Limit"
        for (; claimed < consumer.claimLimitPerRun; claimed++) {
          const result = yield* Effect.uninterruptibleMask((restore) =>
            Effect.gen(function* () {
              yield* restore(Semaphore.take(permits, 1)).pipe(
                observe("permit-wait", "dispatch")
              )
              let transferred = false
              return yield* restore(runtime.claim(consumer.queue.name)).pipe(
                Effect.flatMap((dispatch) => {
                  if (dispatch._tag !== "Started") {
                    return Effect.succeed(dispatch._tag)
                  }
                  return install(dispatch, restore).pipe(
                    Effect.tap(() =>
                      Effect.sync(() => {
                        transferred = true
                      })
                    ),
                    Effect.as("Started" as const)
                  )
                }),
                Effect.ensuring(
                  Effect.suspend(() =>
                    transferred ? Effect.void : Semaphore.release(permits, 1)
                  )
                )
              )
            })
          ).pipe(Effect.result)
          if (result._tag === "Failure") {
            terminal =
              result.failure instanceof JobPolicyIncompatible
                ? "JobPolicyIncompatible"
                : "Failed"
            break
          }
          if (result.success !== "Started") {
            terminal = result.success
            break
          }
        }
        yield* Effect.forEach(executions, Fiber.await, { discard: true })
        if (
          terminal === "Failed" ||
          terminal === "Contended" ||
          terminal === "Unresolved" ||
          terminal === "JobPolicyIncompatible"
        ) {
          return DrainResult.Backoff({
            phase: terminal === "Unresolved" ? "reconciliation" : "claim",
            claimed,
            recovered: recovery.success,
            ...(terminal === "JobPolicyIncompatible" ? { reason: terminal } : {})
          })
        }
        return terminal === "Empty"
          ? DrainResult.Idle({ claimed, recovered: recovery.success })
          : DrainResult.MoreWork({ claimed, recovered: recovery.success })
      })
    )
  }).pipe(observe("drain", "dispatch"))
