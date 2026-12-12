import { ApplicationRelations } from "@effect-jobs/playground-contracts/Jobs"
import { SandboxRef } from "@effect-jobs/playground-contracts/Sandbox"
import { Effect, Option, Schema } from "effect"
import { JobId } from "effect-jobs/JobId"
import { JobAddress } from "effect-jobs/JobIdentity"
import * as Codec from "effect-jobs/JobPayloadCodec"
import { SqlClient } from "effect/sql/SqlClient"
import * as Definitions from "../scenarios/Definitions.js"
import { relations } from "./authority/Schema.js"
import * as Source from "./commands/RepairSource.js"

const decodeScope = Schema.decodeUnknownEffect(
  SandboxRef.pipe(Schema.encodeKeys({ sandboxId: "sandbox_id" }))
)

const decodeCatalog = Schema.decodeUnknownEffect(JobAddress.pipe(Schema.encodeKeys({ name: "kind" })))
const decodeJobId = Schema.decodeUnknownEffect(JobId)

const decodeRelations = Schema.decodeUnknownEffect(ApplicationRelations, {
  onExcessProperty: "error"
})

// Explicit application migration hook, same native migration transaction/client.
// Canonical codec and exact allowlisted catalog validate the old artifact; replacement
// caller data never supplies retained tenant authority. Invalid artifacts stay unavailable.
export const run = (schema: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient
    const definitions = yield* Definitions.Definitions
    const t = relations(schema)
    let after = ""
    let skipped = 0

    for (;;) {
      // The persisted generation constraint fits exactly in double precision.
      const rows = yield* sql.unsafe<Record<string, unknown> & { job_id: string }>(
        `SELECT a.job_id,a.sandbox_id,a.generation::double precision AS generation,a.relations,
          j.queue,j.kind,j.version,p.format_version,p.payload,p.projection
        FROM ${t.associations} a JOIN ${t.jobs} j ON j.id=a.job_id
        LEFT JOIN "${schema}"."job_payloads" p ON p.job_id=j.id
        WHERE a.job_id COLLATE "C">$1 COLLATE "C" AND NOT a.relations ? 'syntheticTenant'
        ORDER BY a.job_id COLLATE "C" LIMIT 50 FOR UPDATE OF a,j`,
        [after]
      )

      if (!rows.length) {
        break
      }

      for (const row of rows) {
        after = row.job_id

        const evidence = yield* Effect.gen(function* () {
          const ref = yield* decodeScope(row)
          const catalog = yield* decodeCatalog(row)

          const definition = definitions.definitions.find(
            (d) =>
              definitions.catalogFor(d).queue === catalog.queue &&
              d.name === catalog.name &&
              d.version === catalog.version
          )

          if (!definition) {
            return null
          }

          const wire = yield* Codec.decodeJobPayload(
            Schema.toEncoded(definition.payload),
            yield* Source.artifact(row)
          )

          const related = yield* decodeRelations(row.relations)

          if (
            wire.sandbox.sandboxId !== ref.sandboxId ||
            wire.sandbox.generation !== ref.generation ||
            wire.actor !== related.syntheticActor ||
            wire.order !== related.syntheticOrderId
          ) {
            return null
          }

          const jobId = yield* decodeJobId(row.job_id)

          return { ref, jobId, tenant: wire.tenant }
        }).pipe(Effect.option)

        if (Option.isNone(evidence) || evidence.value === null) {
          skipped++
          continue
        }

        const { ref, jobId, tenant } = evidence.value

        yield* sql.unsafe(
          `UPDATE ${t.associations} SET relations=relations||jsonb_build_object('syntheticTenant',$4::text) WHERE sandbox_id=$1 AND generation=$2 AND job_id=$3`,
          [ref.sandboxId, ref.generation, jobId, tenant]
        )
      }
    }

    if (skipped > 0) {
      yield* Effect.logWarning("Synthetic tenant backfill skipped invalid or missing evidence").pipe(
        Effect.annotateLogs({ skipped })
      )
    }
  })
