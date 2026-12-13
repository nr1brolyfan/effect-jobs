import * as Fixtures from "@effect-jobs/playground-contracts/Fixtures"
import { JobPage, type JobFilters } from "@effect-jobs/playground-contracts/Jobs"
import { Effect, Schema } from "effect"
import { describe, expect, it, vi } from "vitest"
import * as Queries from "../../../playground-worker/src/persistence/read/Queries.js"
import * as Definitions from "../../../playground-worker/src/scenarios/Definitions.js"
import { CursorCodec } from "../../../playground-worker/src/server/read/CursorCodec.js"
import * as Read from "../../../playground-worker/src/server/read/PostgreSqlRead.js"
import { definitions } from "../../../playground-worker/tests/scenarios/Setup.js"

const mapping = {
  schema: "read_test",
  jobsTable: "jobs",
  sandboxesTable: "sandboxes",
  associationsTable: "associations"
}

const position = {
  version: 2 as const,
  view: "jobs" as const,
  sandbox: Fixtures.sandbox.ref,
  filters: {},
  after: "demo-job-a"
}

const codec = CursorCodec.of({
  encode: () => Effect.succeed("signed-next"),
  decode: () => Effect.succeed(position)
})

const read = (
  rows: unknown,
  filters: JobFilters = {},
  cursor?: string,
  execute = vi.fn(() => Effect.succeed(rows))
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const service = yield* Read.make(mapping)

      return yield* service.list(
        { sandbox: Fixtures.sandbox },
        {
          sandbox: Fixtures.sandbox.ref,
          filters,
          limit: 20,
          ...(cursor === undefined ? {} : { cursor })
        }
      )
    }).pipe(
      Effect.provideService(Definitions.Definitions, definitions),
      Effect.provideService(Read.ReadDatabase, { execute }),
      Effect.provideService(CursorCodec, codec),
      Effect.catchTags({ PlaygroundError: (error) => Effect.succeed(error.code) })
    )
  )

describe("same-snapshot scoped filtered pagination metadata", () => {
  it.each([
    {},
    { state: "Completed" as const },
    { name: "playground.scenario" },
    { state: "Completed" as const, name: "playground.scenario" }
  ])("counts all matching scoped rows before cursor filtering: %j", (filters) => {
    const query = Queries.make(mapping).list(
      Fixtures.sandbox.ref,
      { sandbox: Fixtures.sandbox.ref, filters, limit: 20 },
      "anchor"
    )

    expect(query.values).toEqual([
      Fixtures.sandbox.ref.sandboxId,
      1,
      filters.state ?? null,
      filters.name ?? null,
      "anchor",
      21,
      null,
      null,
      null,
      null,
      null,
      null
    ])

    const filteredStart = query.text.indexOf("filtered AS MATERIALIZED")
    const totals = query.text.slice(query.text.indexOf("totals AS ("), filteredStart)
    const page = query.text.slice(query.text.indexOf("page AS ("))
    const filtered = query.text.slice(filteredStart, query.text.indexOf("page AS ("))
    expect(query.text).toContain("a.sandbox_id=$1 AND a.generation=$2")
    expect(query.text).toContain("(SELECT code FROM status)='ok'")

    expect(filtered).toContain("FROM retained j")
    expect(filtered).toContain("($3::text IS NULL OR j.state=$3)")
    expect(filtered).toContain("($4::text IS NULL OR j.kind=$4)")
    expect(page).toContain("FROM filtered")
    expect(page).toContain('anchor COLLATE "C">$5 COLLATE "C"')
    expect(page).toContain('ORDER BY anchor COLLATE "C" LIMIT $6')
    expect(filtered).toContain("GROUP BY last_failure_code")
    expect(filtered).not.toContain("$5")
    expect(totals).toContain("'total',count(*)")
    expect(totals).toContain("FROM retained j")
    expect(totals).not.toMatch(/\$[3456]/)
    expect(query.text).toContain("(SELECT stats FROM totals) AS stats")
    expect(query.text).toContain('(SELECT count(*) FROM filtered)::double precision AS "filteredTotal"')
    expect(query.text).not.toContain("OFFSET")
  })

  it("retains filtered cardinality even on an empty cursor page and preserves global stats", async () => {
    const result = await read(
      [
        {
          status: "ok",
          items: [],
          filteredTotal: 50,
          attentionStats: Fixtures.page.attentionStats,
          stats: Fixtures.page.stats
        }
      ],
      {},
      "signed-cursor"
    )

    expect(result).toMatchObject({
      items: [],
      nextCursor: null,
      filteredTotal: 50,
      attentionStats: Fixtures.page.attentionStats,
      stats: Fixtures.page.stats
    })

    expect(
      await read(
        [
          {
            status: "ok",
            items: [],
            filteredTotal: 0,
            attentionStats: Fixtures.page.attentionStats,
            stats: Fixtures.page.stats
          }
        ],
        { state: "Dead" }
      )
    ).toMatchObject({ filteredTotal: 0, stats: { total: 1 } })
  })

  it.each([-1, 1.5, NaN, Infinity, "50", undefined])(
    "rejects invalid filteredTotal %s at contract and SQL-output boundaries",
    async (filteredTotal) => {
      expect(Schema.is(JobPage)({ ...Fixtures.page, filteredTotal })).toBe(false)

      expect(
        await read([
          {
            status: "ok",
            items: [],
            filteredTotal,
            attentionStats: Fixtures.page.attentionStats,
            stats: Fixtures.page.stats
          }
        ])
      ).toBe("unavailable")
    }
  )

  it("refuses malformed failure rankings without publishing a partial page", async () => {
    const reason = { code: "card_expired", count: 1 }
    const { items, filteredTotal, attentionStats, stats } = Fixtures.page

    for (const failureCounts of [
      [{ ...reason, count: 0 }],
      [{ ...reason, count: "1" }],
      [{ ...reason, code: "Card expired!" }],
      Array.from({ length: 51 }, () => reason)
    ]) {
      expect(await read([{ status: "ok", items, filteredTotal, attentionStats, stats, failureCounts }])).toBe(
        "unavailable"
      )
    }
  })

  it("rejects foreign filter cursor before querying and refuses expired authority", async () => {
    const execute = vi.fn(() => Effect.succeed([]))

    expect(
      await read(
        [
          {
            status: "ok",
            items: [],
            filteredTotal: 0,
            attentionStats: Fixtures.page.attentionStats,
            stats: Fixtures.page.stats
          }
        ],
        { state: "Dead" },
        "signed-cursor",
        execute
      )
    ).toBe("invalid-request")

    expect(execute).not.toHaveBeenCalled()

    expect(
      await read([
        {
          status: "sandbox-expired",
          items: [],
          filteredTotal: 0,
          attentionStats: Fixtures.page.attentionStats,
          stats: Fixtures.page.stats
        }
      ])
    ).toBe("sandbox-expired")

    expect(
      await read([
        {
          status: "stale-generation",
          items: [],
          filteredTotal: 0,
          attentionStats: Fixtures.page.attentionStats,
          stats: Fixtures.page.stats
        }
      ])
    ).toBe("stale-generation")
  })
})
