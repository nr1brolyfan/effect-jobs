import { Effect } from "effect"
import { maximumMillis } from "../../JobPolicy.js"
import { maximumChildren } from "../../internal/flow/Plan.js"
import { maximumResultBytes } from "../../internal/flow/Results.js"
import { PostgreSqlFailure } from "../PostgreSqlTransaction.js"
import type { ApplicationAdapter } from "../PostgreSqlTransaction.js"
import type { Tables } from "../PostgreSqlSchema.js"
import { relations } from "./FlowSchema.js"
import { ready } from "./Readiness.js"

const failure = () =>
  new PostgreSqlFailure({
    commitKnowledge: "NotCommitted",
    readiness: { reason: "missing-required-constraint", check: "flow" }
  })
const names = (values: unknown, expected: ReadonlyArray<string>) =>
  Array.isArray(values) &&
  values.length === expected.length &&
  values.every((value, i) => value === expected[i])

/** Require the exact mapped relations and structural guards before enabling flow storage. */
export const readyFlow = (
  adapter: ApplicationAdapter,
  mapping: Tables,
  layout?: "mixed"
) => {
  const { jobs, payloads, roots, members } = relations(mapping)
  return ready(adapter, jobs, payloads, "flow").pipe(
    Effect.andThen(
      adapter.ownedTransaction((query) =>
        Effect.gen(function* () {
          const [available] = yield* query.query(
            `SELECT to_regclass($1) IS NOT NULL AND to_regclass($2) IS NOT NULL AS ready,
               EXISTS (SELECT 1 FROM pg_catalog.pg_attribute
                 WHERE attrelid=$3::regclass AND attname='mixed_route_key' AND NOT attisdropped) AS mixed`,
            [roots, members, jobs]
          )
          if (available?.ready !== true || available.mixed !== (layout === "mixed")) {
            return yield* failure()
          }
          const columns = yield* query.query(
            `SELECT a.attrelid=$1::regclass AS root,a.attname::text AS name,a.atttypid::regtype::text AS type,
         a.attnotnull AS required,(a.attgenerated='' AND a.attidentity='' AND NOT a.atthasdef) AS assignable
      FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_class c ON c.oid=a.attrelid
      WHERE a.attrelid IN ($1::regclass,$2::regclass) AND c.relkind='r' AND a.attnum>0 AND NOT a.attisdropped`,
            [roots, members]
          )
          const expected = [
            [true, "parent_job_id", "text", true],
            [true, "join_policy", "text", true],
            [true, "phase", "text", true],
            [true, "publication_id", "uuid", false],
            [true, "reconcile_until", "bigint", false],
            [false, "parent_job_id", "text", true],
            [false, "child_job_id", "text", true],
            [false, "alias", "text", true],
            [false, "child_key", "text", true],
            [false, "ordinal", "integer", true],
            [false, "outcome", "text", false],
            [false, "finalization_receipt", "text", false],
            [false, "result_required", "boolean", true],
            [false, "result_format", "integer", false],
            [false, "result_payload", "bytea", false],
            [false, "result_projection", "bytea", false]
          ] as const
          if (
            !expected.every((entry) =>
              columns.some(
                (column) =>
                  column.root === entry[0] &&
                  column.name === entry[1] &&
                  column.type === entry[2] &&
                  column.required === entry[3] &&
                  column.assignable === true
              )
            )
          ) {
            return yield* failure()
          }
          const constraints = yield* query.query(
            `SELECT c.conrelid=$1::regclass AS root,c.contype AS kind,c.confrelid=$1::regclass AS target_root,
        c.confrelid=$3::regclass AS target_job,c.confdeltype AS deletion,
        pg_catalog.pg_get_expr(c.conbin,c.conrelid) AS expression,
        ARRAY(SELECT a.attname::text FROM unnest(c.conkey) WITH ORDINALITY k(n,i)
          JOIN pg_catalog.pg_attribute a ON a.attrelid=c.conrelid AND a.attnum=k.n ORDER BY k.i) AS columns,
        ARRAY(SELECT a.attname::text FROM unnest(c.confkey) WITH ORDINALITY k(n,i)
          JOIN pg_catalog.pg_attribute a ON a.attrelid=c.confrelid AND a.attnum=k.n ORDER BY k.i) AS target_columns
      FROM pg_catalog.pg_constraint c WHERE c.conrelid IN ($1::regclass,$2::regclass)
        AND c.convalidated AND NOT c.condeferrable`,
            [roots, members, jobs]
          )
          const key = (root: boolean, kind: string, cols: ReadonlyArray<string>) =>
            constraints.some(
              (c) => c.root === root && c.kind === kind && names(c.columns, cols)
            )
          const foreign = (
            root: boolean,
            from: string,
            target: "target_root" | "target_job",
            to: string,
            deletion: string
          ) =>
            constraints.some(
              (c) =>
                c.root === root &&
                c.kind === "f" &&
                names(c.columns, [from]) &&
                c[target] === true &&
                names(c.target_columns, [to]) &&
                c.deletion === deletion
            )
          const check = (root: boolean, expression: string) =>
            constraints.some(
              (c) =>
                c.root === root &&
                c.kind === "c" &&
                typeof c.expression === "string" &&
                c.expression
                  .replace(/'([0-9]+)'::bigint/g, "$1")
                  .replace(/\s|\(|\)|::text/g, "") === expression
            )
          if (
            !key(true, "p", ["parent_job_id"]) ||
            !key(false, "p", ["parent_job_id", "alias", "child_key"]) ||
            !key(false, "u", ["child_job_id"]) ||
            !key(false, "u", ["parent_job_id", "ordinal"]) ||
            !foreign(true, "parent_job_id", "target_job", "id", "c") ||
            !foreign(false, "parent_job_id", "target_root", "parent_job_id", "c") ||
            !foreign(false, "child_job_id", "target_job", "id", "r") ||
            !check(
              true,
              "phase=ANYARRAY['FanOut','WaitingChildren','Collect','JoinFailed']"
            ) ||
            !check(true, "join_policy=ANYARRAY['allSettled','allSucceeded']") ||
            !check(true, "phase='FanOut'=publication_idISNULL") ||
            !check(true, `reconcile_until>=0ANDreconcile_until<=${maximumMillis}`) ||
            !check(false, "outcomeISNOTNULLORfinalization_receiptISNULL") ||
            !check(
              false,
              "outcome=ANYARRAY['Completed','Dead','Isolated','Cancelled']"
            ) ||
            !check(false, "parent_job_id<>child_job_id") ||
            !check(false, "alias~'^[a-z0-9][a-z0-9.-]{0,59}$'") ||
            !check(false, "child_key~'^[a-z0-9][a-z0-9.-]{0,59}$'") ||
            !check(false, `ordinal>=0ANDordinal<=${maximumChildren - 1}`) ||
            !check(
              false,
              "COALESCEoutcome='Completed',falseANDresult_required=result_formatISNOTNULL"
            ) ||
            !check(
              false,
              "result_formatISNULLANDresult_payloadISNULLANDresult_projectionISNULLOR" +
                "result_formatISNOTNULLANDresult_format=1ANDresult_payloadISNOTNULLANDresult_projectionISNOTNULL" +
                "ANDoctet_lengthresult_payload>0ANDoctet_lengthresult_projection>0" +
                `ANDoctet_lengthresult_payload+octet_lengthresult_projection<=${maximumResultBytes}`
            )
          ) {
            return yield* failure()
          }
        })
      )
    )
  )
}
