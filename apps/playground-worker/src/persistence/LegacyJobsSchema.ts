import { createHash } from "node:crypto"
import * as String from "effect/String"
import { relations } from "./authority/Schema.js"

// These identifiers and constraints are inputs to registered v1, v6 and v7
// checksums. They belong to the application, independently of the installed ORM.
export const prefix = `jobs_${String.slice(createHash("sha256").update("jobs").digest("hex"), 0, 16)}`

export const lineage = (schema: string) => {
  const { jobs } = relations(schema)

  return `ALTER TABLE ${jobs}
  ADD COLUMN original_source_job_id text,
  ADD COLUMN source_job_id text,
  ADD COLUMN redrive_kind text,
  ADD CONSTRAINT "${prefix}_lineage" CHECK ((original_source_job_id IS NULL AND source_job_id IS NULL AND redrive_kind IS NULL)
    OR (original_source_job_id IS NOT NULL AND redrive_kind IS NOT NULL)),
  ADD CONSTRAINT "${prefix}_edge_kind" CHECK (redrive_kind IN ('Redrive','CorrectedRedrive')),
  ADD CONSTRAINT "${prefix}_edge_id" CHECK (original_source_job_id <> id),
  ADD CONSTRAINT "${prefix}_edge_live" CHECK (source_job_id = original_source_job_id),
  ADD CONSTRAINT "${prefix}_source_fk" FOREIGN KEY (source_job_id) REFERENCES ${jobs}(id) ON DELETE SET NULL;
CREATE INDEX "${prefix}_source" ON ${jobs} (source_job_id) WHERE source_job_id IS NOT NULL;`
}

export const creationTime = (schema: string) =>
  `ALTER TABLE ${relations(schema).jobs} ADD COLUMN created_at bigint;`
