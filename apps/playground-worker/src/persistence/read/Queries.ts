import type { ListJobs, JobDetailRequest } from "@effect-jobs/playground-contracts/Jobs"
import type { SandboxRef } from "@effect-jobs/playground-contracts/Sandbox"
import { recordedRejection } from "./RecordedRejection.js"

// App-owned read model, not a public library read/admin API. Identifiers are
// configuration only; all request values use PostgreSQL parameters.
export interface Mapping {
  readonly schema: string
  readonly jobsTable: string
  readonly sandboxesTable: string
  readonly associationsTable: string
  readonly payloadsTable?: string
}
export interface Query {
  readonly text: string
  readonly values: ReadonlyArray<unknown>
}

const identifier = (name: string) => {
  if (!/^[a-z_][a-z0-9_]{0,62}$/u.test(name)) {
    throw new Error("Invalid read mapping identifier")
  }

  return `"${name}"`
}

export const summary = `jsonb_build_object(
  'jobId',j.id,'catalog',jsonb_build_object('queue',j.queue,'name',j.kind,'version',j.version),
  'state',j.state,'availableAt',j.available_at,'updatedAt',j.updated_at,
  'completedAt',j.completed_at,'finalizedAttempts',j.attempts_made,
  'stalledCount',j.stalled_count,'lifecycleVersion',j.lifecycle_version,
  'lastFailureCode',j.last_failure_code)`

export const make = (mapping: Mapping) => {
  const schema = identifier(mapping.schema)
  const jobs = `${schema}.${identifier(mapping.jobsTable)}`
  const sandboxes = `${schema}.${identifier(mapping.sandboxesTable)}`
  const associations = `${schema}.${identifier(mapping.associationsTable)}`
  const payloads = `${schema}.${identifier(mapping.payloadsTable ?? "job_payloads")}`
  const problems = `${schema}."job_problems"`
  const members = `${schema}."job_repair_members"`
  const audit = `${schema}."repair_audit"`
  const receipts = `${schema}."command_receipts"`
  const ledger = `${schema}."provider_ledger"`

  if (new Set([mapping.jobsTable, mapping.sandboxesTable, mapping.associationsTable]).size !== 3) {
    throw new Error("Read mapping tables must differ")
  }

  // DB time and authority/data share a single statement snapshot. Reset/expiry
  // committed before statement start is visible; later commits reconcile next read.
  const authority = `WITH authority AS MATERIALIZED (
    SELECT CASE WHEN expires_at <= floor(extract(epoch FROM clock_timestamp())*1000)::bigint
      THEN 'sandbox-expired' WHEN generation <> $2 THEN 'stale-generation' ELSE 'ok' END AS status
    FROM ${sandboxes} WHERE sandbox_id=$1
  ), status AS (
    SELECT coalesce((SELECT status FROM authority),'sandbox-expired') AS code
  )`

  const scoped = `FROM ${associations} a JOIN ${jobs} j ON j.id=a.job_id
    WHERE a.sandbox_id=$1 AND a.generation=$2 AND (SELECT code FROM status)='ok'`

  const roots = `, retained AS MATERIALIZED (
    SELECT j.*,a.relations ${scoped}
  ), recorded AS MATERIALIZED (
    SELECT p.root_job_id,p.problem,tip.state AS tip_state,tip.updated_at AS tip_updated_at
    FROM ${problems} p LEFT JOIN retained tip ON tip.id=p.problem->>'activeSuccessorJobId'
    WHERE p.sandbox_id=$1 AND p.generation=$2 AND (SELECT code FROM status)='ok'
  ), effective AS MATERIALIZED (
    SELECT root_job_id,CASE WHEN problem->>'state'='InProgress' AND
      (tip_state IS NULL OR tip_state IN ('Completed','Dead','Isolated','Cancelled'))
      THEN problem || jsonb_build_object('state',CASE WHEN tip_state='Completed' AND problem->>'outcomeKnowledge'='KnownFailure' THEN 'Resolved' ELSE 'Open' END,
        'version',(problem->>'version')::bigint+1,'updatedAt',coalesce(tip_updated_at,floor(extract(epoch FROM clock_timestamp())*1000)::bigint),
        'resolution',CASE WHEN tip_state='Completed' AND problem->>'outcomeKnowledge'='KnownFailure' THEN
          jsonb_build_object('kind','SuccessorCompleted','reason',NULL,'successorJobId',problem->>'activeSuccessorJobId','observedAt',tip_updated_at) ELSE NULL END)
      ELSE problem END AS problem FROM recorded
    UNION ALL
    SELECT j.id,jsonb_build_object('rootJobId',j.id,'state','Open','version',0,'updatedAt',j.updated_at,
       'activeSuccessorJobId',NULL,'outcomeKnowledge',CASE WHEN EXISTS(SELECT 1 FROM ${ledger} l WHERE l.sandbox_id=$1 AND l.generation=$2 AND l.job_id=j.id AND ${recordedRejection}) THEN 'KnownFailure' ELSE 'Unknown' END,'resolution',NULL)
    FROM retained j WHERE j.state IN ('Dead','Isolated')
      AND NOT EXISTS(SELECT 1 FROM ${members} m WHERE m.sandbox_id=$1 AND m.generation=$2 AND m.job_id=j.id)
      AND NOT EXISTS(SELECT 1 FROM recorded p WHERE p.root_job_id=j.id)
  ), representatives AS MATERIALIZED (
    SELECT e.root_job_id,e.problem,coalesce(
      (SELECT id FROM retained WHERE id=e.problem->>'activeSuccessorJobId'),
      (SELECT id FROM retained WHERE id=e.root_job_id),
      (SELECT j.id FROM ${members} m JOIN retained j ON j.id=m.job_id WHERE m.sandbox_id=$1 AND m.generation=$2 AND m.root_job_id=e.root_job_id ORDER BY j.id COLLATE "C" LIMIT 1)
    ) AS representative_id FROM effective e
  ), attention AS (
    SELECT jsonb_build_object('Open',count(*) FILTER(WHERE problem->>'state'='Open'),
      'InProgress',count(*) FILTER(WHERE problem->>'state'='InProgress'),
      'Resolved',count(*) FILTER(WHERE problem->>'state'='Resolved'),
      'needsAttention',count(*) FILTER(WHERE problem->>'state' IN ('Open','InProgress'))) AS stats FROM effective
  )`

  const totals = `, totals AS (
    SELECT jsonb_build_object('total',count(*),
      'Pending',count(*) FILTER(WHERE j.state='Pending'),
      'RetryScheduled',count(*) FILTER(WHERE j.state='RetryScheduled'),
      'Active',count(*) FILTER(WHERE j.state='Active'),
      'Completed',count(*) FILTER(WHERE j.state='Completed'),
      'Cancelled',count(*) FILTER(WHERE j.state='Cancelled'),
      'Dead',count(*) FILTER(WHERE j.state='Dead'),
      'Isolated',count(*) FILTER(WHERE j.state='Isolated')) AS stats FROM retained j
  )`

  const refValues = (ref: SandboxRef) => [ref.sandboxId, ref.generation]

  const related = `SELECT m.job_id AS id,jsonb_build_object('jobId',m.job_id,'state',j.state,
      'kind',coalesce(j.redrive_kind,(SELECT CASE WHEN e.action='redrive' THEN 'Redrive' ELSE 'CorrectedRedrive' END FROM ${schema}."job_repairs" e WHERE e.sandbox_id=$1 AND e.generation=$2 AND e.result_job_id=m.job_id),
      (SELECT 'Redrive' FROM ${schema}."operator_redrives" e WHERE e.sandbox_id=$1 AND e.generation=$2 AND e.original_successor_job_id=m.job_id)),
      'sourceAvailable',j.id IS NOT NULL) AS item
    FROM ${members} m LEFT JOIN retained j ON j.id=m.job_id
    WHERE m.sandbox_id=$1 AND m.generation=$2 AND m.root_job_id=coalesce(
      (SELECT root_job_id FROM ${members} WHERE sandbox_id=$1 AND generation=$2 AND job_id=$3),$3)
      AND m.job_id<>$3`

  const facts = `, facts AS MATERIALIZED (
    SELECT lpad(j.updated_at::text,15,'0')||':~snapshot' AS id,jsonb_build_object('_tag','Snapshot','job',${summary},'observedAt',j.updated_at) AS item
    FROM retained j WHERE j.id=$3
    UNION ALL
    SELECT lpad((r.receipt->'result'->>'observedAt'),15,'0')||':'||r.request_id||':'||(r.receipt->'result'->>'action'),
      jsonb_build_object('_tag','Operator','requestId',r.request_id,'action',r.receipt->'result'->>'action',
        'sourceJobId',r.receipt->'result'->>'sourceJobId','resultJobId',r.receipt->'result'->>'resultJobId',
        'observedAt',(r.receipt->'result'->>'observedAt')::bigint)
    FROM ${receipts} r WHERE r.sandbox_id=$1 AND r.generation=$2 AND r.operation='Operator' AND r.receipt->'result'->>'_tag'='Committed'
      AND (r.receipt->'result'->>'sourceJobId'=$3 OR r.receipt->'result'->>'resultJobId'=$3)
    UNION ALL
    SELECT lpad(a.observed_at::text,15,'0')||':'||a.identity||':'||a.action,
      a.fact - ARRAY['repairReason','operatorCategory','investigation','changes','validation']::text[]
    FROM ${audit} a WHERE a.sandbox_id=$1 AND a.generation=$2 AND a.root_job_id=coalesce(
      (SELECT root_job_id FROM ${members} WHERE sandbox_id=$1 AND generation=$2 AND job_id=$3),$3)
  )`

  // JSON can expand each control character to six bytes before the signed
  // cursor's base64url encoding. Escape only keys over budget, with at most
  // three UTF-8 bytes per request-ID UTF-16 unit. The 1024-character token
  // allows 735 JSON bytes after accounting for the signature and base64url,
  // leaving room for the cursor envelope and native sandbox/job IDs.
  // The '~' prefix is disjoint from legacy timestamp-prefixed keys. Compare
  // the decoded key under the original collation, including for old cursors.
  const historyKey = `CASE WHEN octet_length(to_json(id)::text)>420 THEN
    '~'||(SELECT string_agg(CASE WHEN ascii(ch)<32 OR ch IN ('%','"',chr(92))
      THEN '%'||lpad(to_hex(ascii(ch)),2,'0') ELSE ch END,'' ORDER BY n)
      FROM regexp_split_to_table(id,'') WITH ORDINALITY AS chars(ch,n))
    ELSE id END`

  const historyBoundary = `CASE WHEN left($4::text,1)='~' THEN
    (SELECT convert_from(string_agg(CASE WHEN left(token[1],1)='%'
      THEN decode(substr(token[1],2),'hex') ELSE convert_to(token[1],'UTF8') END,
      ''::bytea ORDER BY n),'UTF8')
      FROM regexp_matches(substr($4::text,2),'%[0-9a-f]{2}|[^%]','g') WITH ORDINALITY AS parts(token,n))
    ELSE $4::text END`

  // Keep the entire match set narrow. Counts and ranking precede the keyset
  // boundary; only the requested page (plus one) needs JSON job summaries.
  const listing = (view: "jobs" | "problems") => {
    const isProblemList = view === "problems"

    const source = isProblemList
      ? `SELECT r.root_job_id AS anchor,r.problem,j.id,j.last_failure_code
         FROM representatives r LEFT JOIN retained j ON j.id=r.representative_id`
      : `SELECT j.id AS anchor,j.id,j.last_failure_code FROM retained j`

    const resolution = isProblemList
      ? `AND ($13::text IS NULL OR r.problem->>'state'=$13)
         AND (NOT $14::boolean OR r.problem->>'state' IN ('Open','InProgress'))`
      : ""

    const item = isProblemList
      ? `jsonb_build_object('problem',p.problem,'representative',CASE WHEN j.id IS NULL THEN NULL ELSE ${summary} END)`
      : summary

    const text = `${authority}${roots}${totals}, filtered AS MATERIALIZED (
      ${source}
      WHERE ($3::text IS NULL OR j.state=$3) AND ($4::text IS NULL OR j.kind=$4)
        AND ($7::text IS NULL OR j.queue=$7) AND ($8::text IS NULL OR j.last_failure_code=$8)
        AND ($9::bigint IS NULL OR j.updated_at >= $9) AND ($10::bigint IS NULL OR j.updated_at < $10)
        AND ($11::text IS NULL OR j.relations->>'syntheticOrderId'=$11)
        AND ($12::text IS NULL OR strpos(lower(j.id COLLATE "C"),$12)>0
          OR strpos(lower((j.relations->>'syntheticOrderId') COLLATE "C"),$12)>0
          OR strpos(lower((j.relations->>'syntheticActor') COLLATE "C"),$12)>0
          ${isProblemList ? `OR strpos(lower(r.root_job_id COLLATE "C"),$12)>0` : ""})
        ${resolution}
    ), failures AS (
      SELECT last_failure_code AS code,count(*) AS n FROM filtered
      WHERE last_failure_code IS NOT NULL GROUP BY last_failure_code
      ORDER BY n DESC,last_failure_code COLLATE "C" LIMIT 50
    ), page AS (
      SELECT * FROM filtered WHERE ($5::text IS NULL OR anchor COLLATE "C">$5 COLLATE "C")
      ORDER BY anchor COLLATE "C" LIMIT $6
    ) SELECT (SELECT code FROM status) AS status,(SELECT stats FROM totals) AS stats,
      (SELECT stats FROM attention) AS "attentionStats",(SELECT count(*) FROM filtered)::double precision AS "filteredTotal",
      (SELECT coalesce(jsonb_agg(jsonb_build_object('code',code,'count',n) ORDER BY n DESC,code COLLATE "C"),'[]'::jsonb)
        FROM failures) AS "failureCounts",
      coalesce(jsonb_agg(${item} ORDER BY p.anchor COLLATE "C"),'[]'::jsonb) AS items
      FROM page p LEFT JOIN retained j ON j.id=p.id`

    return (ref: SandboxRef, request: ListJobs, after: string | null): Query => {
      const { filters } = request

      return {
        text,
        values: [
          ...refValues(ref),
          filters.state ?? null,
          filters.name ?? null,
          after,
          request.limit + 1,
          filters.queue ?? null,
          filters.failure ?? null,
          filters.updatedFrom ?? null,
          filters.updatedBefore ?? null,
          filters.order ?? null,
          filters.search?.toLowerCase() ?? null,
          ...(isProblemList ? [filters.resolution ?? null, filters.needsAttention === true] : [])
        ]
      }
    }
  }

  return {
    list: listing("jobs"),
    problems: listing("problems"),
    detail: (ref: SandboxRef, request: JobDetailRequest): Query => ({
      text: `${authority}${roots}${facts}, related_page AS (${related} ORDER BY m.job_id COLLATE "C" LIMIT 51), history_page AS (SELECT * FROM facts ORDER BY id COLLATE "C" LIMIT 51)
      SELECT (SELECT code FROM status) AS status,(
        SELECT jsonb_build_object('sandbox',jsonb_build_object('sandboxId',$1::text,'generation',$2::bigint),'job',${summary},
          'createdAt',j.created_at,'producer',jsonb_build_object('operation',j.operation,'operationId',j.operation_id,'slot',j.slot),'policy',j.policy,'relations',j.relations,
          'leaseObservation',CASE WHEN j.state='Active' AND j.lease_expires_at IS NOT NULL THEN jsonb_build_object(
            'status',CASE WHEN j.lease_expires_at <= floor(extract(epoch FROM statement_timestamp())*1000)::bigint THEN 'Expired' ELSE 'Held' END,
            'observedAt',floor(extract(epoch FROM statement_timestamp())*1000)::bigint) END)
        FROM retained j WHERE j.id=$3) AS detail,
        (SELECT jsonb_build_object('rootJobId',e.root_job_id,'problem',e.problem) FROM effective e WHERE e.root_job_id=coalesce((SELECT root_job_id FROM ${members} WHERE sandbox_id=$1 AND generation=$2 AND job_id=$3),$3)) AS problem,
        (SELECT jsonb_build_object('accepted',l.accepted,'invocations',l.invocations) FROM ${ledger} l WHERE l.sandbox_id=$1 AND l.generation=$2 AND l.job_id=$3 AND EXISTS(SELECT 1 FROM retained WHERE id=$3)) AS provider,
        (SELECT jsonb_build_object('originalSourceJobId',j.original_source_job_id,'sourceJobId',j.source_job_id,'kind',j.redrive_kind) FROM retained j WHERE j.id=$3 AND j.original_source_job_id IS NOT NULL) AS lineage,
        (SELECT format_version FROM ${payloads} WHERE job_id=$3 AND EXISTS(SELECT 1 FROM retained WHERE id=$3)) AS format_version,
        (SELECT payload FROM ${payloads} WHERE job_id=$3 AND EXISTS(SELECT 1 FROM retained WHERE id=$3)) AS payload,
        (SELECT projection FROM ${payloads} WHERE job_id=$3 AND EXISTS(SELECT 1 FROM retained WHERE id=$3)) AS projection,
        coalesce((SELECT jsonb_agg(item ORDER BY id COLLATE "C") FROM related_page),'[]'::jsonb) AS related,
        coalesce((SELECT jsonb_agg(jsonb_build_object('key',${historyKey},'item',item) ORDER BY id COLLATE "C") FROM history_page),'[]'::jsonb) AS history`,
      values: [...refValues(ref), request.jobId]
    }),
    related: (
      ref: SandboxRef,
      request: JobDetailRequest & { readonly limit: number },
      after: string | null
    ): Query => ({
      text: `${authority}${roots}, page AS (${related} AND ($4::text IS NULL OR m.job_id COLLATE "C">$4 COLLATE "C") ORDER BY m.job_id COLLATE "C" LIMIT $5)
      SELECT (SELECT code FROM status) AS status,EXISTS(SELECT 1 FROM retained WHERE id=$3) AS found,coalesce(jsonb_agg(item ORDER BY id COLLATE "C"),'[]'::jsonb) AS items FROM page`,
      values: [...refValues(ref), request.jobId, after, request.limit + 1]
    }),
    history: (
      ref: SandboxRef,
      request: JobDetailRequest & { readonly limit: number },
      after: string | null
    ): Query => ({
      text: `${authority}${roots}${facts}, boundary AS (SELECT ${historyBoundary} AS after),
      page AS (SELECT facts.* FROM facts CROSS JOIN boundary WHERE (after IS NULL OR id COLLATE "C">after COLLATE "C") ORDER BY id COLLATE "C" LIMIT $5)
      SELECT (SELECT code FROM status) AS status,EXISTS(SELECT 1 FROM retained WHERE id=$3) AS found,coalesce(jsonb_agg(jsonb_build_object('key',${historyKey},'item',item) ORDER BY id COLLATE "C"),'[]'::jsonb) AS items FROM page`,
      values: [...refValues(ref), request.jobId, after, request.limit + 1]
    })
  }
}
