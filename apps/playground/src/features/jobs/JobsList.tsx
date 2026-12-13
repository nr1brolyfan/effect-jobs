/* oxlint-disable effecttsgo/unstable-api-usage -- Pinned atom-react 4.0.5 is the supported Effect Atom subscription API. */
import { useAtomValue } from "@effect/atom-react"
import * as stylex from "@stylexjs/stylex"
import { Schema } from "effect"
import { JobState } from "effect-jobs/JobLifecycle"
import { useLayoutEffect } from "react"
import { Pagination } from "../../ui/Pagination.js"
import { Button, Icon, TabsRoot, TabsList, TabsTab, TabsPanel } from "../../ui/Primitives.js"
import { stateOrder, stateLabels } from "../../ui/Theme.stylex.js"
import { layout } from "./Dashboard.stylex.js"
import { classes } from "./DashboardClasses.js"
import { JobFilters } from "./JobFilters.js"
import { JobsTable } from "./JobsTable.js"
import type { Runtime } from "./Runtime.js"
import { stateDots } from "./StatsChart.stylex.js"

export const JobsList = (props: { readonly runtime: Runtime }) => {
  const query = useAtomValue(props.runtime.views.query)
  const list = useAtomValue(props.runtime.views.list)
  const status = useAtomValue(props.runtime.views.status)
  const stats = useAtomValue(props.runtime.atoms.stats)
  const state = { ...query, ...list, ...status }
  const filtered = Object.values(state.filters).some(Boolean)
  useLayoutEffect(() => props.runtime.restoreViewport(), [props.runtime, state.resultsCurrent, state.page])

  return (
    <section {...classes("jobs-panel", layout.panel)} aria-label="Jobs list">
      <div {...classes("panel-heading", layout.panelHeading)}>
        <h2 {...stylex.props(layout.heading)}>
          {state.filters.needsAttention || state.filters.resolution ? "Problems" : "Executions"}
        </h2>
        <span role="status" {...stylex.props(layout.resultsLabel)}>
          <span className="results-count">
            {state.page && state.resultsCurrent
              ? `${state.page.filteredTotal} ${state.page.filteredTotal === 1 ? "result" : "results"}${state.error ? " · stale" : ""}`
              : state.loading
                ? "Loading…"
                : "Results unavailable"}
          </span>
          {state.page && !state.resultsCurrent && " · Previous results shown"}
        </span>
        {filtered && (
          <Button variant="ghost" onClick={() => void props.runtime.run(props.runtime.filter({}))}>
            Clear filters
          </Button>
        )}
        <JobFilters
          key={`${query.sandbox.ref.sandboxId}:${query.sandbox.ref.generation}`}
          runtime={props.runtime}
          filters={state.filters}
          failures={state.resultsCurrent ? state.page?.failureCounts : undefined}
        />
      </div>
      {state.problemRows && (
        <p {...stylex.props(layout.hint)}>One row per problem chain. State counts include all executions.</p>
      )}
      <TabsRoot
        value={state.filters.state ?? "all"}
        onValueChange={(value) => {
          void props.runtime.run(
            props.runtime.filter({
              ...state.filters,
              state: Schema.is(JobState)(value) ? value : undefined
            })
          )
        }}
      >
        <TabsList wrap={false} aria-label="Job states" {...classes("state-tabs", layout.tabs)}>
          <TabsTab
            value="all"
            data-jobs-focus-fallback={!state.filters.state || undefined}
            {...classes("state-tab", layout.tab)}
            {...(stats ? { count: stats.total } : {})}
          >
            All jobs
          </TabsTab>
          {stateOrder.map((tab) => (
            <TabsTab
              key={tab}
              value={tab}
              data-jobs-focus-fallback={state.filters.state === tab || undefined}
              {...classes("state-tab", layout.tab)}
              {...(stats ? { count: stats[tab] } : {})}
            >
              <span aria-hidden="true" {...stylex.props(layout.dot, stateDots[tab])} />
              {stateLabels[tab]}
            </TabsTab>
          ))}
        </TabsList>
        <TabsPanel value={state.filters.state ?? "all"} keepMounted>
          <div aria-busy={state.loading}>
            {state.page === undefined ? (
              <div {...classes("empty-state", layout.empty)}>
                <Icon name="jobs" />
                <strong>{state.error ? "Job data is unavailable" : "Connecting to your workspace"}</strong>
              </div>
            ) : (
              <JobsTable runtime={props.runtime} data={state.page.items} problems={state.problemRows} />
            )}
          </div>
          <div {...classes("pagination", layout.pagination)}>
            <Pagination
              {...state.pagination}
              current={state.displayedQuery?.pageNumber ?? state.pagination.current}
              hasPrevious={
                state.displayedQuery ? state.displayedQuery.pageNumber > 1 : state.pagination.hasPrevious
              }
              hasNext={state.page ? state.page.nextCursor !== null : state.pagination.hasNext}
              disabled={state.error === "sandbox-expired"}
              busy={state.loading}
              onPage={(n) => void props.runtime.run(props.runtime.goTo(n))}
              onFirst={() => void props.runtime.run(props.runtime.first)}
              onPrevious={() => void props.runtime.run(props.runtime.previous)}
              onNext={() => void props.runtime.run(props.runtime.next)}
            />
            <label {...stylex.props(layout.pageSize)}>
              <span {...stylex.props(layout.pageSizeLabel)}>Rows per page</span>
              <select
                {...stylex.props(layout.select, layout.pageSizeSelect)}
                aria-label="Rows per page"
                value={state.pageSize}
                disabled={state.error === "sandbox-expired"}
                onChange={(event) => {
                  const size = Number(event.target.value)

                  if (size === 20 || size === 50) {
                    void props.runtime.run(props.runtime.setPageSize(size))
                  }
                }}
              >
                <option value="20">20</option>
                <option value="50">50</option>
              </select>
            </label>
          </div>
        </TabsPanel>
      </TabsRoot>
    </section>
  )
}
