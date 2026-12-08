// @effect-diagnostics unstableApiUsage:off
// Test-only flow on its own PostgreSQL mapping. The DO stores only the wake.
import { DurableObjectState } from "@alchemy.run/cloudflare/Workers/DurableObjectState"
import { Clock, Duration, Effect, Schema, type Redacted } from "effect"
import * as Reactivity from "effect/reactivity/Reactivity"
import * as Job from "effect-jobs/Job"
import { JobFailures } from "effect-jobs/JobFailure"
import * as JobFlow from "effect-jobs/JobFlow"
import * as Queue from "effect-jobs/JobQueue"
import * as Flow from "effect-jobs/PostgreSqlFlow"
import * as Native from "effect-jobs/PostgreSqlNative"
import { PostgreSqlApplication } from "effect-jobs/PostgreSqlTransaction"
import * as PostgresClient from "../src/PostgresClient.js"
import { makeWake } from "../src/Wake.js"

export const makeFlowProbe = (
  databaseUrl: Effect.Effect<Redacted.Redacted<string>>,
  scenario: "lost-wake" | "restart"
) =>
  Effect.gen(function* () {
    const state = yield* DurableObjectState
    const parents = yield* Queue.make(`${scenario}-parents`)
    const children = yield* Queue.make(`${scenario}-children`)
    const child = yield* Job.make({ name: "example.double", payload: Schema.Int })
    const definition = yield* JobFlow.make({
      name: "example.sum",
      payload: Schema.Int,
      join: "allSucceeded",
      children: {
        double: { job: child, queue: children, result: Schema.NumberFromString }
      }
    })

    const open = Effect.gen(function* () {
      const client = yield* PostgresClient.make(yield* databaseUrl)
      const flow = yield* Flow.make({
        schema: "alchemy_flow_probe",
        operationResponseBudget: Duration.millis(500)
      }).pipe(
        Effect.provideService(
          PostgreSqlApplication,
          Native.make({ client, operationTimeout: Duration.millis(2500) })
        )
      )
      // Append every call rather than deduplicating, so the oracle can see duplicates.
      const record = (stage: string, jobId: string, value: number) =>
        client`INSERT INTO alchemy_flow_probe.calls (stage, job_id, value)
               VALUES (${stage}, ${jobId}, ${value})`.pipe(
          Effect.mapError(() => JobFailures.OutcomeUnknown())
        )
      const handlers = yield* JobFlow.handlers(definition, parents, {
        fanOut: (input, plan) =>
          record("fan-out", input.context.jobId, input.payload).pipe(
            Effect.as([
              plan.group("double", [
                { key: "a", payload: input.payload },
                { key: "b", payload: input.payload + 1 }
              ])
            ])
          ),
        children: {
          double: (input) =>
            record("child", input.context.jobId, input.payload).pipe(
              Effect.as(input.payload * 2)
            )
        },
        collect: (input, results) =>
          Effect.gen(function* () {
            const page = yield* results.page({ child: "double" })
            let sum = 0
            for (const entry of page.entries) {
              if (entry._tag === "Completed") {
                sum += entry.result
              }
            }
            yield* record("collect", input.context.jobId, sum)
          })
      })
      const worker = yield* flow.worker(handlers, {
        queues: [{ queue: parents }, { queue: children, concurrency: 2 }]
      })
      return { flow, worker }
    }).pipe(Effect.provide(Reactivity.layer))

    const wake = yield* makeWake(
      Effect.scoped(
        Effect.gen(function* () {
          const { worker } = yield* open
          const limits = { maxJobs: 2, recoveryLimit: 2 }
          // Children first: the initial alarm publishes the plan, then yields with
          // both children still pending. The next alarm can drain both queues.
          const childResult =
            scenario === "restart" ? yield* worker.drain(children, limits) : undefined
          const parentResult = yield* worker.drain(parents, limits)
          const result =
            childResult?._tag === "Backoff" ||
            (parentResult._tag === "Idle" && childResult?._tag === "MoreWork")
              ? childResult
              : parentResult
          // No schedule observation in this fixture: exercise the finite Idle repair.
          const observedAt = yield* Clock.currentTimeMillis
          return {
            result,
            hint: {
              observedAt,
              nextAvailableAt: null,
              nextRecoveryAt: null,
              saturated: false
            }
          }
        })
      )
    )

    return {
      start: () =>
        Effect.gen(function* () {
          yield* wake.prearm
          const enqueued = yield* Effect.scoped(
            Effect.flatMap(open, (runtime) =>
              runtime.flow.withTransaction(definition, (enqueue) =>
                enqueue({
                  operation: "example.flow",
                  operationId: scenario,
                  queue: parents,
                  payload: 3
                })
              )
            )
          )
          yield* wake.nudge
          return enqueued
        }),
      drainChild: () =>
        Effect.gen(function* () {
          const result = yield* Effect.scoped(
            Effect.flatMap(open, (runtime) =>
              runtime.worker.drain(children, { maxJobs: 1, recoveryLimit: 1 })
            )
          )
          // Deliberately omit the parent nudge after child commit. Only read the existing alarm.
          const alarm = yield* state.storage.getAlarm()
          return { result, alarm }
        })
    }
  })
