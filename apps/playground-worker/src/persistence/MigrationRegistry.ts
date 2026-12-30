import { createHash } from "node:crypto"
import * as Demo from "../demo/Schema.ts"
import * as LocalPrivate from "./authority/LocalPrivateSchema.ts"
import * as Authority from "./authority/Schema.ts"
import * as Operators from "./commands/OperatorSchema.ts"
import * as Repairs from "./commands/RepairSchema.ts"
import * as LegacyJobs from "./LegacyJobsSchema.ts"
import * as LegacyJobsV1 from "./LegacyJobsV1.ts"
import * as LegacyOperatorsV4 from "./LegacyOperatorsV4.ts"

// App-owned descriptors. Only explicit setup runs these; never event code.
export interface MigrationDescriptor {
  readonly id: string
  readonly checksum: string
  readonly sql: string
}

export const migrations = (schema: string): ReadonlyArray<MigrationDescriptor> => {
  const sql =
    LegacyJobsV1.migration(schema) +
    Authority.proposal(schema) +
    `
    ALTER TABLE "${schema}"."sandboxes"
      ADD CHECK (length(sandbox_id) BETWEEN 1 AND 128),
      ADD CHECK (expires_at BETWEEN 1 AND 253402300799999);
    ALTER TABLE "${schema}"."associations"
      ADD CHECK (generation BETWEEN 1 AND 9007199254740991),
      ADD CHECK (jsonb_typeof(relations)='object');`

  const operators = LegacyOperatorsV4.operatorMigration(schema) + Operators.proposal(schema)
  const repairs = LegacyJobs.lineage(schema) + Repairs.proposal(schema)
  const creationTime = LegacyJobs.creationTime(schema)

  return Object.freeze([
    {
      id: "playground-v1",
      sql,
      checksum: createHash("sha256").update(sql).digest("hex")
    },
    {
      id: "playground-demo-v2",
      sql: Demo.proposal(schema),
      checksum: createHash("sha256").update(Demo.proposal(schema)).digest("hex")
    },
    {
      id: "playground-demo-volume-v3",
      sql: Demo.volumeProposal(schema),
      checksum: createHash("sha256").update(Demo.volumeProposal(schema)).digest("hex")
    },
    {
      id: "playground-operators-v4",
      sql: operators,
      checksum: createHash("sha256").update(operators).digest("hex")
    },
    {
      id: "playground-local-private-v5",
      sql: LocalPrivate.proposal(schema),
      checksum: createHash("sha256").update(LocalPrivate.proposal(schema)).digest("hex")
    },
    {
      id: "playground-job-repairs-v6",
      sql: repairs,
      checksum: createHash("sha256").update(repairs).digest("hex")
    },
    {
      id: "playground-job-creation-time-v7",
      sql: creationTime,
      checksum: createHash("sha256").update(creationTime).digest("hex")
    }
  ])
}

// Run the v6 synthetic tenant backfill only with the pinned alpha.6 worker.

// The v6 descriptor is immutable. Keep this check usable both before and
// after its lineage backfill, including after live job references are gone.
export const auditRedriveTimes = (schema: string) => {
  const { receipts } = Authority.relations(schema)

  return `SELECT count(*) AS mismatches FROM "${schema}"."operator_redrives" e
    LEFT JOIN ${receipts} r USING (sandbox_id,generation,operation,request_id)
    WHERE r.receipt->'result'->'observedAt' IS DISTINCT FROM to_jsonb(e.observed_at)`
}

/** Execute in the migration transaction immediately before applying v6. */
export const preflightRepairs = (schema: string) => {
  const { receipts } = Authority.relations(schema)

  return `DO $preflight$ BEGIN
    LOCK TABLE ${receipts}, "${schema}"."operator_redrives" IN SHARE ROW EXCLUSIVE MODE;
    IF (${auditRedriveTimes(schema)}) <> 0 THEN
      RAISE EXCEPTION 'Inconsistent historical redrive time';
    END IF;
  END $preflight$;`
}
