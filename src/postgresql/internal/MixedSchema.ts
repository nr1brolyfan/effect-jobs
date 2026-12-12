import { childOperation } from "../../internal/flow/Plan.js"
import * as Schema from "../PostgreSqlSchema.js"
import * as FlowSchema from "./FlowSchema.js"

export const routeConstraint = `pg_column_size(mixed_route_key) <= 1024 AND COALESCE(
  (mixed_route_key->>'_tag') = ANY (ARRAY['Standalone','Root','Child'])
  AND mixed_route_key->'catalog' = jsonb_build_object('queue',queue,'name',kind,'version',version)
  AND (mixed_route_key->>'_tag' = 'Child') = (operation = '${childOperation}'), false)`
export const routeGuardBody = `
BEGIN
  IF NEW.mixed_route_key IS DISTINCT FROM OLD.mixed_route_key THEN
    RAISE EXCEPTION 'immutable job route' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END`
export const routeTriggerName = "mixed_route_immutable"
export const routeGuardName = (mapping: Schema.Tables) => `${Schema.indexPrefix(mapping)}_route_guard`

export const routeGuard = (mapping: Schema.Tables) => {
  const checked = Schema.tables(mapping)

  return `"${checked.schema}"."${routeGuardName(checked)}"`
}

export const routeIndexes = [
  {
    nameSuffix: "mix_due",
    check: "due-index",
    columns: ["queue", "mixed_route_key", "available_at", "id"],
    predicate: "state = ANY (ARRAY['Pending','RetryScheduled'])"
  },
  {
    nameSuffix: "mix_exp",
    check: "expiry-index",
    columns: ["queue", "mixed_route_key", "lease_expires_at", "id"],
    predicate: "state = 'Active'"
  }
] as const

/** Experimental fresh layout only. Run as the migration owner, then grant a
 * dedicated mixed-runtime role access only to this mapping. No legacy grants. */
export const migration = (mapping: Schema.Tables) => {
  const { jobs } = FlowSchema.relations(mapping)
  const prefix = Schema.indexPrefix(mapping)
  const guard = routeGuard(mapping)

  return `${Schema.migration(mapping)}
${FlowSchema.migration(mapping)}
ALTER TABLE ${jobs} ADD COLUMN mixed_route_key jsonb NOT NULL
  CONSTRAINT "${prefix}_mix_route" CHECK (${routeConstraint});
CREATE FUNCTION ${guard}() RETURNS trigger LANGUAGE plpgsql AS $guard$${routeGuardBody}
$guard$;
CREATE TRIGGER ${routeTriggerName} BEFORE UPDATE OF mixed_route_key ON ${jobs}
  FOR EACH ROW EXECUTE FUNCTION ${guard}();
${routeIndexes
  .map(
    (index) =>
      `CREATE INDEX "${prefix}_${index.nameSuffix}" ON ${jobs} (${index.columns.join(",")}) WHERE ${index.predicate};`
  )
  .join("\n")}`
}
