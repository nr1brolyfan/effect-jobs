import type { SandboxRef } from "@effect-jobs/playground-contracts/Sandbox"
// Qualification-only fixture. Public enqueue owns jobs/payloads; app SQL owns associations.
// @effect-diagnostics unstableApiUsage:off
import { Effect } from "effect"
import { PostgreSqlJobs } from "effect-jobs/PostgreSqlJobs"
import { SqlClient } from "effect/sql/SqlClient"
import * as Event from "../../src/execution/Event.js"
import * as Plan from "../../src/scenarios/Plan.js"
import { definitions as eventDefinitions } from "../scenarios/Setup.js"

export const seed = (config: Event.Config, ref: SandboxRef, count: number, group: "pending" | "due") =>
  Event.run(
    config,
    Effect.void,
    Effect.gen(function* () {
      const jobs = yield* PostgreSqlJobs
      const sql = yield* SqlClient

      return yield* jobs.withTransaction(() =>
        Effect.gen(function* () {
          const authority = yield* sql.unsafe<{ now: string }>(
            `SELECT floor(extract(epoch FROM clock_timestamp())*1000)::bigint AS now FROM "${config.schema}".sandboxes WHERE sandbox_id=$1 AND generation=$2 AND expires_at>floor(extract(epoch FROM clock_timestamp())*1000)::bigint FOR UPDATE`,
            [ref.sandboxId, ref.generation]
          )

          if (!authority.length || !Number.isInteger(count) || count < 1 || count > 60) {
            return yield* Effect.die("invalid qualification seed")
          }

          const workload = group === "pending" ? 0 : 1
          const availableAt = group === "pending" ? Number(authority[0]!.now) + 3600000 : 1

          const ids = yield* Effect.forEach(
            Array.from({ length: count }, (_, index) => index),
            (index) =>
              Effect.gen(function* () {
                const [job] = yield* Plan.plan(
                  {
                    sandbox: ref,
                    requestId: `refresh-${workload}-${index}`,
                    scenario: "success",
                    count: 1
                  },
                  ref,
                  workload,
                  availableAt
                )

                const result = yield* Plan.enqueue(job!)

                yield* sql.unsafe(
                  `INSERT INTO "${config.schema}".associations(sandbox_id,generation,job_id,relations) VALUES($1,$2,$3,'{}'::jsonb)`,
                  [ref.sandboxId, ref.generation, result.jobId]
                )

                return result.jobId
              })
          )

          yield* sql.unsafe(
            `UPDATE "${config.schema}".sandboxes SET retained_jobs=retained_jobs+$2 WHERE sandbox_id=$1`,
            [ref.sandboxId, count]
          )

          return ids.sort()
        })
      )
    }),
    eventDefinitions
  )
