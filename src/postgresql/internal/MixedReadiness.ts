import { Data, Effect, Schema } from "effect"
import type { ApplicationAdapter } from "../PostgreSqlTransaction.js"
import type { Tables } from "../PostgreSqlSchema.js"
import { relations } from "./FlowSchema.js"
import { readyFlow } from "./FlowReadiness.js"
import {
  routeConstraint,
  routeGuardBody,
  routeGuardName,
  routeIndexes,
  routeTriggerName
} from "./MixedSchema.js"

export interface MixedRoles {
  readonly runtimeRole: string
  readonly legacyRoles?: ReadonlyArray<string>
}

/** A required property of the mixed mapping or its configured roles did not match.
 * @category errors
 */
export class MixedReadinessError extends Data.TaggedError("MixedReadinessError")<{
  readonly check:
    | "route-column"
    | "route-constraint"
    | "route-trigger"
    | "due-index"
    | "expiry-index"
    | "runtime-role"
    | "legacy-role"
}> {}

const RouteLayout = Schema.Struct({
  route_column: Schema.Boolean,
  route_constraint: Schema.Boolean,
  route_trigger: Schema.Boolean
})
const Index = Schema.Struct({
  columns: Schema.Array(Schema.String),
  predicate: Schema.String.pipe(Schema.NullOr)
})
const decodeIndexes = Schema.decodeUnknownEffect(Schema.Array(Index))
const decodeRouteLayout = Schema.decodeUnknownEffect(RouteLayout)
const normalizeExpression = (sql: string) => sql.replace(/\s|\(|\)|::text/g, "")
const decodeRoles = Schema.decodeUnknownEffect(
  Schema.Struct({
    runtime_ok: Schema.Boolean,
    legacy_ok: Schema.Boolean
  })
)

/** Startup evidence only: ACLs on the isolated layout are the actual fence. */
export const readyMixed = (
  adapter: ApplicationAdapter,
  mapping: Tables,
  roles: MixedRoles
) => {
  const { jobs, payloads, roots, members } = relations(mapping)
  const legacyRoles = [...new Set(roles.legacyRoles ?? [])]
  return adapter
    .ownedTransaction((query) =>
      Effect.gen(function* () {
        const [rawLayout] = yield* query.query(
          `WITH route AS (
        SELECT a.* FROM pg_catalog.pg_attribute a
        JOIN pg_catalog.pg_class r ON r.oid=a.attrelid
        JOIN pg_catalog.pg_namespace n ON n.oid=r.relnamespace
        WHERE n.nspname=$1 AND r.relname=$2 AND r.relkind='r'
          AND a.attname='mixed_route_key' AND NOT a.attisdropped
      ) SELECT
        EXISTS(SELECT 1 FROM route WHERE atttypid='jsonb'::regtype AND attnotnull
          AND attgenerated='' AND attidentity='' AND NOT atthasdef) AS route_column,
        EXISTS(SELECT 1 FROM pg_catalog.pg_constraint c JOIN route a ON c.conrelid=a.attrelid
          WHERE c.contype='c' AND c.convalidated
            AND regexp_replace(pg_catalog.pg_get_expr(c.conbin,c.conrelid), '[[:space:]()]|::text', '', 'g')=$6) AS route_constraint,
        EXISTS(SELECT 1 FROM route a JOIN pg_catalog.pg_trigger t ON t.tgrelid=a.attrelid
          JOIN pg_catalog.pg_proc f ON f.oid=t.tgfoid
          JOIN pg_catalog.pg_language l ON l.oid=f.prolang
          WHERE t.tgname=$3 AND NOT t.tgisinternal AND t.tgtype=19
            AND t.tgenabled IN ('O','A') AND t.tgnargs=0 AND t.tgqual IS NULL
            AND t.tgattr::text=a.attnum::text
            AND f.pronamespace=(SELECT oid FROM pg_catalog.pg_namespace WHERE nspname=$1)
            AND f.proname=$4 AND f.pronargs=0 AND l.lanname='plpgsql'
            AND NOT f.prosecdef AND f.prosrc=$5
        ) AS route_trigger`,
          [
            mapping.schema,
            mapping.jobsTable,
            routeTriggerName,
            routeGuardName(mapping),
            `${routeGuardBody}\n`,
            normalizeExpression(routeConstraint)
          ]
        )
        const layout = yield* decodeRouteLayout(rawLayout).pipe(
          Effect.mapError(() => new MixedReadinessError({ check: "route-column" }))
        )
        if (!layout.route_column) {
          return yield* new MixedReadinessError({ check: "route-column" })
        }
        if (!layout.route_constraint) {
          return yield* new MixedReadinessError({ check: "route-constraint" })
        }
        if (!layout.route_trigger) {
          return yield* new MixedReadinessError({ check: "route-trigger" })
        }
        const rawIndexes = yield* query.query(
          `SELECT ARRAY(
        SELECT a.attname::text FROM unnest(i.indkey) WITH ORDINALITY AS k(n,o)
        JOIN pg_catalog.pg_attribute a ON a.attrelid=i.indrelid AND a.attnum=k.n ORDER BY k.o
      ) AS columns, pg_catalog.pg_get_expr(i.indpred,i.indrelid) AS predicate
      FROM pg_catalog.pg_index i
      JOIN pg_catalog.pg_class c ON c.oid=i.indexrelid
      JOIN pg_catalog.pg_am am ON am.oid=c.relam
      JOIN pg_catalog.pg_class r ON r.oid=i.indrelid
      JOIN pg_catalog.pg_namespace n ON n.oid=r.relnamespace
      WHERE n.nspname=$1 AND r.relname=$2 AND am.amname='btree'
        AND i.indisvalid AND i.indisready AND i.indislive
        AND i.indnkeyatts=4 AND i.indnatts=4 AND i.indoption::text='0 0 0 0'
        AND NOT EXISTS (
          SELECT 1 FROM unnest(i.indclass::oid[], i.indkey::smallint[], i.indcollation::oid[]) AS k(op,n,collation_oid)
          JOIN pg_catalog.pg_opclass op ON op.oid=k.op
          JOIN pg_catalog.pg_attribute a ON a.attrelid=i.indrelid AND a.attnum=k.n
          WHERE NOT op.opcdefault OR a.attcollation<>k.collation_oid
        )`,
          [mapping.schema, mapping.jobsTable]
        )
        const indexes = yield* decodeIndexes(rawIndexes).pipe(
          Effect.mapError(() => new MixedReadinessError({ check: "due-index" }))
        )
        for (const required of routeIndexes) {
          if (
            !indexes.some(
              (index) =>
                index.columns.length === required.columns.length &&
                required.columns.every((column, i) => index.columns[i] === column) &&
                index.predicate !== null &&
                normalizeExpression(index.predicate) ===
                  normalizeExpression(required.predicate)
            )
          ) {
            return yield* new MixedReadinessError({ check: required.check })
          }
        }
        const [rawRoles] = yield* query.query(
          `WITH namespace AS (
        SELECT oid FROM pg_catalog.pg_namespace WHERE nspname=$4
      ), mapped AS (
        SELECT c.* FROM unnest($1::text[]) names(name)
        JOIN pg_catalog.pg_class c ON c.relname=(pg_catalog.parse_ident(names.name))[2]
        JOIN namespace n ON n.oid=c.relnamespace
      ), principals AS (
        SELECT p.oid,p.rolname::text=$2 AS runtime FROM pg_catalog.pg_roles p
        WHERE p.rolname::text=$2 OR p.rolname::text=ANY($3::text[])
      ), reachable AS (
        SELECT r.*,p.runtime FROM principals p JOIN pg_catalog.pg_roles r
          ON r.oid=p.oid OR pg_has_role(p.oid,r.oid,'SET')
      ), elevated AS (
        SELECT DISTINCT runtime FROM reachable
        WHERE rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls
          OR pg_catalog.has_parameter_privilege(oid,'session_replication_role','SET')
          OR oid=(SELECT datdba FROM pg_catalog.pg_database WHERE datname=current_database())
      )
      SELECT (
        current_user::text=$2 AND session_user::text=$2 AND (SELECT count(*) FROM mapped)=4
        AND has_schema_privilege((SELECT oid FROM namespace),'USAGE')
        AND pg_catalog.current_setting('session_replication_role') IN ('origin','local')
        AND NOT EXISTS (SELECT 1 FROM elevated WHERE runtime)
        AND NOT EXISTS (
          SELECT 1 FROM reachable r WHERE r.runtime AND
            (has_schema_privilege(r.oid,(SELECT oid FROM namespace),'CREATE') OR EXISTS (
              SELECT 1 FROM mapped m WHERE pg_has_role(r.oid,m.relowner,'USAGE')
                OR has_table_privilege(r.oid,m.oid,'TRIGGER,TRUNCATE')
                OR has_table_privilege(r.oid,m.oid,'SELECT WITH GRANT OPTION,INSERT WITH GRANT OPTION,UPDATE WITH GRANT OPTION,DELETE WITH GRANT OPTION')
            ))
        )
        AND NOT EXISTS (
          SELECT 1 FROM mapped m
          CROSS JOIN unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE']) AS needed(privilege)
          WHERE NOT has_table_privilege(m.oid,needed.privilege) OR row_security_active(m.oid)
        )
      ) AS runtime_ok, (
        (SELECT count(*) FROM principals WHERE NOT runtime)=cardinality($3::text[])
        AND NOT EXISTS (SELECT 1 FROM elevated WHERE NOT runtime)
        AND NOT EXISTS (
          SELECT 1 FROM reachable r WHERE NOT r.runtime AND
            (has_schema_privilege(r.oid,(SELECT oid FROM namespace),'USAGE,CREATE') OR EXISTS (
              SELECT 1 FROM mapped m WHERE pg_has_role(r.oid,m.relowner,'USAGE')
                OR has_table_privilege(r.oid,m.oid,'SELECT,INSERT,UPDATE,DELETE,TRIGGER,TRUNCATE')
                OR has_any_column_privilege(r.oid,m.oid,'SELECT,INSERT,UPDATE,REFERENCES')
            ))
        )
      ) AS legacy_ok`,
          [
            [jobs, payloads, roots, members],
            roles.runtimeRole,
            legacyRoles,
            mapping.schema
          ]
        )
        const grants = yield* decodeRoles(rawRoles).pipe(
          Effect.mapError(() => new MixedReadinessError({ check: "runtime-role" }))
        )
        if (!grants.runtime_ok) {
          return yield* new MixedReadinessError({ check: "runtime-role" })
        }
        if (!grants.legacy_ok) {
          return yield* new MixedReadinessError({ check: "legacy-role" })
        }
      })
    )
    .pipe(Effect.andThen(readyFlow(adapter, mapping, "mixed")))
}
