/** Prototype: identify a route before leasing, and return the same evidence on reconciliation. */
import { Effect, Metric, Result, Schema } from "effect"
import { JobId } from "../../JobId.js"
import { JobAddress } from "../../JobIdentity.js"
import { EpochMillis } from "../../JobPolicy.js"
import { JobStoreProtocolError, type ClaimedJob } from "../../JobStore.js"
import { ChildName, childOperation } from "../../internal/flow/Plan.js"
import type { TransactionQuery } from "../PostgreSqlTransaction.js"
import { matchesChildIdentity, type FlowRelations } from "./FlowSchema.js"
import { Integer } from "./Rows.js"

export type MixedRoute = typeof MixedRoute.Type
const MixedRoute = Schema.Union([
  Schema.TaggedStruct("Standalone", { catalog: JobAddress }),
  Schema.TaggedStruct("Root", { catalog: JobAddress }),
  Schema.TaggedStruct("Child", {
    catalog: JobAddress,
    parent: JobAddress,
    alias: ChildName
  })
])
const decodeRoute = Schema.decodeUnknownResult(MixedRoute, { onExcessProperty: "error" })
const RouteId: unique symbol = Symbol("effect-jobs/prototype/mixed-route")

const address = (catalog: JobAddress) => ({
  queue: catalog.queue,
  name: catalog.name,
  version: catalog.version
})
export const routeIdentity = (route: MixedRoute): MixedRoute => {
  const catalog = address(route.catalog)
  return route._tag === "Child"
    ? { _tag: "Child", catalog, parent: address(route.parent), alias: route.alias }
    : { _tag: route._tag, catalog }
}
export const routeKey = (route: MixedRoute) => JSON.stringify(routeIdentity(route))

export const mixedClaimAttempts = 8
const Expired = Schema.Struct({ id: JobId, mixed_route_key: MixedRoute })
export type MixedClaimCandidate = typeof MixedClaimCandidate.Type
const MixedClaimCandidate = Schema.Struct({
  ...Expired.fields,
  // Keep the exact int8 values for the fixed-row fence. Validate the lifecycle
  // snapshot only after locking, so an invalid value can be quarantined.
  available_at: Schema.BigIntFromString,
  lifecycle_version: Schema.BigIntFromString
})
const CandidateObservation = Schema.Struct({
  ...MixedClaimCandidate.fields,
  locked_at: Integer.pipe(Schema.decodeTo(EpochMillis), Schema.NullOr)
}).pipe(
  Schema.encodeKeys({
    id: "candidate_id",
    mixed_route_key: "candidate_route",
    available_at: "candidate_available_at",
    lifecycle_version: "candidate_version"
  })
)
const decodeObservation = Schema.decodeUnknownEffect(CandidateObservation)
const decodeRows = <S extends Schema.Top>(row: S) => {
  const decode = Schema.decodeUnknownEffect(Schema.Array(row), {
    onExcessProperty: "error"
  })
  return (rows: unknown) =>
    decode(rows).pipe(
      Effect.mapError(() => new JobStoreProtocolError({ reason: "invalid-artifact" }))
    )
}
const decodeExpired = decodeRows(
  Schema.Union([
    Expired,
    Schema.Struct({ id: Schema.Null, mixed_route_key: Schema.Null })
  ])
)
const repairSignals = Metric.counter("effect_jobs_mixed_expiry_repair_total", {
  incremental: true
})

export const claimedRoute = (claim: ClaimedJob) => {
  if (!(RouteId in claim)) {
    return undefined
  }
  const route = decodeRoute(claim[RouteId])
  return Result.isSuccess(route) ? route.success : undefined
}

export const makeMixedRouting = (
  relations: FlowRelations & { readonly jobs: string; readonly payloads: string },
  routes: ReadonlyArray<MixedRoute>
) => {
  const catalog = `jsonb_build_object('queue',j.queue,'name',j.kind,'version',j.version)`
  const installed = new Map<string, Map<string, MixedRoute>>()
  const decodeInstalled = Schema.decodeSync(MixedRoute, { onExcessProperty: "error" })
  for (const raw of routes) {
    const route = decodeInstalled(raw)
    const byKey = installed.get(route.catalog.queue) ?? new Map<string, MixedRoute>()
    const key = routeKey(route)
    if (byKey.size >= 128 || byKey.has(key)) {
      throw new JobStoreProtocolError({ reason: "invalid-input" })
    }
    byKey.set(key, routeIdentity(route))
    installed.set(route.catalog.queue, byKey)
  }
  // Both 1:1 joins are backed by the flow relation's keys. Inconsistent rows
  // have no route; in particular a detached child never becomes standalone.
  const joins = `LEFT JOIN ${relations.roots} r ON r.parent_job_id=j.id
      LEFT JOIN ${relations.members} m ON m.child_job_id=j.id
      LEFT JOIN ${relations.jobs} parent_job ON parent_job.id=m.parent_job_id
      LEFT JOIN ${relations.roots} parent_flow ON parent_flow.parent_job_id=parent_job.id
      CROSS JOIN LATERAL (SELECT CASE
        WHEN r.parent_job_id IS NULL AND m.child_job_id IS NOT NULL AND m.outcome IS NULL
          AND j.operation='${childOperation}' AND j.operation_id=parent_job.id
          AND parent_job.state='WaitingChildren' AND parent_flow.phase='WaitingChildren'
          THEN jsonb_build_object('_tag','Child','catalog',${catalog},'alias',m.alias,
            'parent', jsonb_build_object('queue',parent_job.queue,'name',parent_job.kind,'version',parent_job.version))
        WHEN m.child_job_id IS NULL AND j.operation<>'${childOperation}'
          AND (r.parent_job_id IS NULL OR r.phase IN ('FanOut','Collect'))
          THEN jsonb_build_object('_tag',CASE WHEN r.parent_job_id IS NULL THEN 'Standalone' ELSE 'Root' END,
            'catalog',${catalog})
        END AS value) route`
  const routeMatches = "j.mixed_route_key=route.value"
  const identityMatches = `(route.value->>'_tag'<>'Child' OR ${matchesChildIdentity})`
  const matches = `${routeMatches} AND ${identityMatches}`
  // Verify within the ordered index scan. Keep the point lookup correlated so
  // the planner does not flatten the flow joins and sort an entire route.
  const verifiedRoute = `CROSS JOIN LATERAL (
    SELECT m.parent_job_id,${identityMatches} AS identity_ok FROM (VALUES (1)) seed(n) ${joins}
    WHERE ${routeMatches} OFFSET 0
  ) verified`
  const dueJobs = `FROM ${relations.jobs} j ${verifiedRoute}
    WHERE j.queue=$2 AND j.mixed_route_key=allowed.value
      AND j.state IN ('Pending','RetryScheduled') AND j.available_at <= cutoff.now`
  const keysFor = (queue: string, supported?: ReadonlyArray<JobAddress>) => {
    const wanted =
      supported === undefined
        ? undefined
        : new Set(supported.map((catalog) => JSON.stringify(address(catalog))))
    return JSON.stringify(
      [...(installed.get(queue)?.values() ?? [])].filter(
        (route) => wanted === undefined || wanted.has(JSON.stringify(route.catalog))
      )
    )
  }
  return {
    joins,
    matches,
    projection: `,CASE WHEN ${matches} THEN route.value END AS mixed_route`,
    keysFor,
    selectCandidate: (
      query: TransactionQuery,
      queue: string,
      keys: string,
      skipped: ReadonlyArray<string>
    ) =>
      Effect.gen(function* () {
        // The materialized single ID drives LockRows. Keep the candidate on a
        // lock miss, and sample the clock only after the locked row is returned.
        const [row] = yield* query.query(
          `WITH cutoff AS MATERIALIZED (SELECT floor(extract(epoch FROM clock_timestamp())*1000)::bigint AS now)
        , candidate AS MATERIALIZED (
          SELECT head.* FROM cutoff CROSS JOIN jsonb_array_elements($1::jsonb) AS allowed(value)
          CROSS JOIN LATERAL (
             SELECT j.id,j.available_at,j.lifecycle_version,j.mixed_route_key
            ${dueJobs}
              AND verified.identity_ok AND j.id <> ALL($3::text[])
            ORDER BY j.available_at,j.id LIMIT 1
          ) head ORDER BY head.available_at,head.id LIMIT 1
        ), locked AS MATERIALIZED (
          SELECT j.*,route.value AS mixed_route
          FROM candidate c JOIN ${relations.jobs} j ON j.id=c.id ${joins}
          WHERE j.queue=$2 AND j.mixed_route_key=c.mixed_route_key AND ${matches}
            AND j.available_at=c.available_at AND j.lifecycle_version=c.lifecycle_version
            AND j.state IN ('Pending','RetryScheduled')
           FOR UPDATE OF j SKIP LOCKED
         ), repair AS (
           SELECT CASE WHEN EXISTS (SELECT 1 FROM candidate) THEN false ELSE EXISTS (
             SELECT 1 FROM cutoff CROSS JOIN jsonb_array_elements($1::jsonb) AS allowed(value)
             CROSS JOIN LATERAL (
               SELECT 1 ${dueJobs} AND NOT verified.identity_ok LIMIT 1
             ) inconsistent
           ) END AS bad_child_slot
         ) SELECT c.id AS candidate_id,c.mixed_route_key AS candidate_route,
           c.available_at::text AS candidate_available_at,c.lifecycle_version::text AS candidate_version,
           CASE WHEN l.id IS NOT NULL THEN floor(extract(epoch FROM clock_timestamp())*1000)::bigint END AS locked_at,
           l.*,p.format_version,p.payload,p.projection,repair.bad_child_slot
           FROM repair LEFT JOIN candidate c ON true LEFT JOIN locked l ON l.id=c.id
           LEFT JOIN ${relations.payloads} p ON p.job_id=l.id
           WHERE c.id IS NOT NULL OR repair.bad_child_slot`,
          [keys, queue, skipped]
        )
        if (row === undefined) {
          return undefined
        }
        if (row.bad_child_slot === true) {
          return yield* new JobStoreProtocolError({ reason: "invalid-artifact" })
        }
        const { locked_at: lockedAt, ...candidate } = yield* decodeObservation(row).pipe(
          Effect.mapError(() => new JobStoreProtocolError({ reason: "invalid-artifact" }))
        )
        return { candidate, lockedAt, row }
      }),
    expired: (
      query: TransactionQuery,
      queue: string,
      cutoff: number,
      limit: number,
      keys: string
    ) =>
      query
        .query(
          `WITH candidates AS MATERIALIZED (
          SELECT head.* FROM jsonb_array_elements($1::jsonb) AS allowed(value)
          CROSS JOIN LATERAL (
             SELECT j.id,j.lease_expires_at,j.mixed_route_key,verified.parent_job_id
             FROM ${relations.jobs} j ${verifiedRoute}
             WHERE j.queue=$2 AND j.mixed_route_key=allowed.value
               AND j.state='Active' AND j.lease_expires_at <= $3 AND verified.identity_ok
            ORDER BY j.lease_expires_at,j.id LIMIT $4
          ) head ORDER BY head.lease_expires_at,head.id LIMIT $4
        ), repair AS (
          SELECT 1 FROM jsonb_array_elements($1::jsonb) AS allowed(value)
          CROSS JOIN LATERAL (
            SELECT verified.identity_ok FROM ${relations.jobs} j ${verifiedRoute}
            WHERE j.queue=$2 AND j.mixed_route_key=allowed.value
              AND j.state='Active' AND j.lease_expires_at <= $3
            ORDER BY j.lease_expires_at,j.id LIMIT 1
          ) oldest WHERE NOT oldest.identity_ok LIMIT 1
        ) SELECT id,mixed_route_key FROM (
          SELECT * FROM candidates UNION ALL SELECT NULL,NULL,NULL,NULL FROM repair
        ) observed ORDER BY COALESCE(parent_job_id,id) COLLATE "C",id COLLATE "C"`,
          [keys, queue, cutoff, limit]
        )
        .pipe(
          Effect.flatMap(decodeExpired),
          Effect.flatMap((rows) => {
            // At most one signal per scan. A malformed head cannot consume
            // the limit, fail the transaction or stop subsequent claims.
            const candidates = rows.filter((row) => row.id !== null)
            return rows.length === candidates.length
              ? Effect.succeed(candidates)
              : Metric.update(repairSignals, 1).pipe(
                  Effect.provideService(Metric.CurrentMetricAttributes, {}),
                  Effect.as(candidates)
                )
          })
        ),
    attach: (claim: ClaimedJob, raw: unknown) =>
      Result.flatMap(
        Result.mapError(
          decodeRoute(raw),
          () => new JobStoreProtocolError({ reason: "invalid-artifact" })
        ),
        (route) =>
          installed.get(route.catalog.queue)?.has(routeKey(route))
            ? Result.succeed({ ...claim, [RouteId]: route })
            : Result.fail(new JobStoreProtocolError({ reason: "invalid-artifact" }))
      )
  }
}

export type MixedRouting = ReturnType<typeof makeMixedRouting>
