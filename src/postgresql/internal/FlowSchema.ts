import { childOperation, maximumChildren } from "../../internal/flow/Plan.js"
import { maximumResultBytes } from "../../internal/flow/Results.js"
import { maximumMillis } from "../../JobPolicy.js"
import * as Schema from "../PostgreSqlSchema.js"
import { PostgreSqlConfigurationError } from "../PostgreSqlSchema.js"

export type FlowRelations = Pick<ReturnType<typeof relations>, "roots" | "members">

/** SQL predicate for the job (j) and membership (m) aliases. */
export const matchesChildIdentity = `(j.operation='${childOperation}'
  AND j.operation_id=m.parent_job_id
  AND j.slot=('c' || length(m.alias)::text || '.' || m.alias || '.' || m.child_key))`

/** Experimental relations for the isolated PostgreSQL slice, not a package export. */
export const relations = (mapping: Schema.Tables) => {
  const checked = Schema.tables(mapping)
  const prefix = Schema.indexPrefix(checked)
  const roots = `${prefix}_flows`
  const members = `${prefix}_flow_members`
  if (
    [roots, members].some(
      (name) => name === checked.jobsTable || name === checked.payloadsTable
    )
  ) {
    throw new PostgreSqlConfigurationError({ field: "jobsTable" })
  }
  return {
    ...Schema.relations(checked),
    roots: `"${checked.schema}"."${roots}"`,
    members: `"${checked.schema}"."${members}"`
  }
}

/** App-applied only on isolated flow qualification storage. Existing runtime readiness
 * and legacy mutation paths have not been upgraded to accept this layout. */
export const migration = (mapping: Schema.Tables): string => {
  const { jobs, roots, members } = relations(mapping)
  return `
DO $effect_jobs_flow$
DECLARE state_constraint text; state_count integer;
BEGIN
  LOCK TABLE ${jobs} IN ACCESS EXCLUSIVE MODE;
  SELECT min(conname::text), count(*) INTO state_constraint, state_count
  FROM pg_catalog.pg_constraint
  WHERE conrelid='${jobs}'::regclass AND contype='c'
    AND regexp_replace(pg_get_expr(conbin,conrelid), '[[:space:]()]|::text', '', 'g') =
      'state=ANYARRAY[''Pending'',''Active'',''RetryScheduled'',''Completed'',''Dead'',''Isolated'',''Cancelled'']';
  IF state_count <> 1 OR EXISTS (SELECT 1 FROM ${jobs} WHERE operation='${childOperation}') THEN
    RAISE EXCEPTION 'incompatible flow qualification storage';
  END IF;
  EXECUTE format('ALTER TABLE ${jobs} DROP CONSTRAINT %I', state_constraint);
  ALTER TABLE ${jobs} ADD CHECK (state IN (
    'Pending','Active','RetryScheduled','Completed','Dead','Isolated','Cancelled','WaitingChildren'
  ));
END $effect_jobs_flow$;
CREATE TABLE ${roots} (
  parent_job_id text PRIMARY KEY REFERENCES ${jobs}(id) ON DELETE CASCADE,
  join_policy text NOT NULL CHECK (join_policy IN ('allSettled','allSucceeded')),
  phase text NOT NULL CHECK (phase IN ('FanOut','WaitingChildren','Collect','JoinFailed')),
  publication_id uuid,
  reconcile_until bigint CHECK (reconcile_until BETWEEN 0 AND ${maximumMillis}),
  CHECK ((phase = 'FanOut') = (publication_id IS NULL))
);
CREATE TABLE ${members} (
  parent_job_id text NOT NULL REFERENCES ${roots}(parent_job_id) ON DELETE CASCADE,
  child_job_id text NOT NULL UNIQUE REFERENCES ${jobs}(id) ON DELETE RESTRICT,
  alias text NOT NULL CHECK (alias ~ '^[a-z0-9][a-z0-9.-]{0,59}$'),
  child_key text NOT NULL CHECK (child_key ~ '^[a-z0-9][a-z0-9.-]{0,59}$'),
  ordinal integer NOT NULL CHECK (ordinal BETWEEN 0 AND ${maximumChildren - 1}),
  outcome text CHECK (outcome IN ('Completed','Dead','Isolated','Cancelled')),
  finalization_receipt text CHECK (outcome IS NOT NULL OR finalization_receipt IS NULL),
  result_required boolean NOT NULL,
  result_format integer,
  result_payload bytea,
  result_projection bytea,
  CHECK ((result_format IS NULL AND result_payload IS NULL AND result_projection IS NULL)
    OR (result_format IS NOT NULL AND result_format = 1 AND result_payload IS NOT NULL
      AND result_projection IS NOT NULL AND octet_length(result_payload) > 0
      AND octet_length(result_projection) > 0
      AND octet_length(result_payload) + octet_length(result_projection) <= ${maximumResultBytes})),
  CHECK ((COALESCE(outcome = 'Completed',false) AND result_required) = (result_format IS NOT NULL)),
  CHECK (parent_job_id <> child_job_id),
  PRIMARY KEY (parent_job_id, alias, child_key),
  UNIQUE (parent_job_id, ordinal)
);`
}
