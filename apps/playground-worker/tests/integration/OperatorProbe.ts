import type {
  JobOperatorCommand,
  JobOperatorReceiptRequest
} from "@effect-jobs/playground-contracts/Operators"
import type { JobRepairCommand } from "@effect-jobs/playground-contracts/Repairs"
import type { SandboxRef } from "@effect-jobs/playground-contracts/Sandbox"
// Qualification fixtures use public lifecycle ports; application SQL only owns associations.
// @effect-diagnostics unstableApiUsage:off
import { Duration, Effect, Redacted, Schema } from "effect"
import { FailureCode } from "effect-jobs/FailureCode"
import * as Policy from "effect-jobs/JobPolicy"
import * as Retry from "effect-jobs/JobRetryPolicy"
import { PostgreSqlJobs } from "effect-jobs/PostgreSqlJobs"
import { SqlClient } from "effect/sql/SqlClient"
import * as Event from "../../src/execution/Event.js"
import * as OperatorAuthority from "../../src/persistence/authority/PostgreSqlOperatorTransactions.js"
import * as OperatorPersistence from "../../src/persistence/commands/OperatorPersistence.js"
import { OperatorTransactions } from "../../src/persistence/commands/OperatorTransactions.js"
import { CommandTransactionFailure } from "../../src/persistence/commands/Transactions.js"
import * as Definitions from "../../src/scenarios/Definitions.js"
import * as Plan from "../../src/scenarios/Plan.js"
import { Application } from "../../src/server/Services.js"
import { definitions as eventDefinitions } from "../scenarios/Setup.js"
export const seed = (
  config: Event.Config,
  ref: SandboxRef,
  state: "Pending" | "RetryScheduled" | "Dead" | "Isolated" | "Active" = "Pending",
  workload = 0
) =>
  Event.run(
    config,
    Effect.void,
    Effect.gen(function* () {
      const definitions = yield* Definitions.Definitions
      const jobs = yield* PostgreSqlJobs
      const sql = yield* SqlClient

      const { id, catalog } = yield* jobs.withTransaction(() =>
        Effect.gen(function* () {
          const [clock] = yield* sql.unsafe<{ now: string }>(
            "SELECT floor(extract(epoch FROM clock_timestamp())*1000)::bigint AS now"
          )

          const [job] = yield* Plan.plan(
            {
              sandbox: ref,
              requestId: crypto.randomUUID(),
              scenario: "success",
              count: 1
            },
            ref,
            workload,
            // Claims order by availability, then ID. Put the fixture ahead of
            // already-due starter jobs and earlier operator successors.
            state === "Pending" ? Number(clock!.now) + 3600000 : 1
          )

          const result = yield* Plan.enqueue({
            ...job!,
            policy: yield* Policy.make({ retry: Retry.fixed(Duration.seconds(600)) })
          })

          yield* sql.unsafe(`INSERT INTO "${config.schema}".associations VALUES ($1,$2,$3,'{}'::jsonb)`, [
            ref.sandboxId,
            ref.generation,
            result.jobId
          ])

          yield* sql.unsafe(
            `UPDATE "${config.schema}".sandboxes SET retained_jobs=retained_jobs+1 WHERE sandbox_id=$1`,
            [ref.sandboxId]
          )

          // A slot can move to a new catalog while historical definitions stay registered.
          const slot = definitions.Producer.slots[job!.workload]

          return {
            id: result.jobId,
            catalog: { queue: slot.queue.name, name: slot.job.name, version: slot.job.version }
          }
        })
      )

      if (state !== "Pending") {
        const claim = yield* jobs.store.claim({
          queue: catalog.queue,
          supportedCatalog: [catalog],
          leaseToken: crypto.randomUUID()
        })

        if (claim._tag !== "Claimed" || claim.claim.snapshot.jobId !== id) {
          return yield* Effect.die(
            `fixture claim for ${catalog.name}: ${claim._tag === "Claimed" ? "wrong job" : claim._tag}`
          )
        }

        if (state !== "Active") {
          const finalization =
            state === "RetryScheduled"
              ? {
                  _tag: "Retry" as const,
                  code: Schema.decodeSync(FailureCode)("fixture_retry")
                }
              : {
                  _tag: state === "Dead" ? ("Dead" as const) : ("Isolate" as const),
                  code: Schema.decodeSync(FailureCode)("fixture_terminal")
                }

          const result = yield* jobs.store.finalize({
            ownership: claim.claim.ownership,
            before: claim.claim.snapshot,
            finalization
          })

          if (result._tag !== "Applied") {
            return yield* Effect.die("fixture finalize failed")
          }
        }
      }

      return id
    }),
    eventDefinitions
  )
export const execute = (config: Event.Config, credential: string, command: JobOperatorCommand) =>
  Event.run(
    config,
    Effect.void,
    Effect.gen(function* () {
      const app = yield* Application

      return yield* app.execute(yield* app.authenticate(Redacted.make(credential)), command)
    }),
    eventDefinitions
  )
export const repair = (config: Event.Config, credential: string, command: JobRepairCommand) =>
  Event.run(
    config,
    Effect.void,
    Effect.gen(function* () {
      const app = yield* Application

      return yield* app.repairs.execute(yield* app.authenticate(Redacted.make(credential)), command)
    }),
    eventDefinitions
  )

export const lookup = (config: Event.Config, credential: string, request: JobOperatorReceiptRequest) =>
  Event.run(
    config,
    Effect.void,
    Effect.gen(function* () {
      const app = yield* Application

      return yield* app.receipt(yield* app.authenticate(Redacted.make(credential)), request)
    }),
    eventDefinitions
  )

// Synthetic lost owning COMMIT response after the real native transaction resolves.
// This tests reconciliation, not a network/server-crash guarantee.
export const lostCommit = (config: Event.Config, credential: string, command: JobOperatorCommand) =>
  Event.run(
    config,
    Effect.void,
    Effect.gen(function* () {
      const app = yield* Application
      const access = yield* app.authenticate(Redacted.make(credential))
      const transactions = yield* OperatorAuthority.make(config.schema)

      const service = yield* OperatorPersistence.make.pipe(
        Effect.provideService(OperatorTransactions, {
          ...transactions,
          owned: (access, command, body) =>
            transactions
              .owned(access, command, body)
              .pipe(
                Effect.flatMap(() =>
                  Effect.fail(new CommandTransactionFailure({ commitKnowledge: "Unknown" }))
                )
              )
        })
      )

      return yield* service.execute(access, command)
    }),
    eventDefinitions
  )
