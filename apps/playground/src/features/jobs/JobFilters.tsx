import type { JobFilters as Filters } from "@effect-jobs/playground-contracts/Jobs"
import { JobResolutionState } from "@effect-jobs/playground-contracts/Repairs"
import * as Catalogs from "@effect-jobs/playground-contracts/ScenarioCatalogs"
import * as stylex from "@stylexjs/stylex"
import { Schema } from "effect"
import { JobId } from "effect-jobs/JobId"
import { Icon } from "../../ui/Primitives.js"
import { layout } from "./Dashboard.stylex.js"
import { jobName } from "./Design.js"
import { catalogName } from "./details/Navigation.js"
import type { Runtime } from "./Runtime.js"

export function JobFilters(props: { readonly runtime: Runtime; readonly filters: Filters }) {
  const { filters, runtime } = props

  return (
    <div {...stylex.props(layout.filters)} role="group" aria-label="Job filters">
      <form
        {...stylex.props(layout.lookup)}
        role="search"
        onSubmit={(event) => {
          event.preventDefault()
          const jobId = new FormData(event.currentTarget).get("jobId")

          if (Schema.is(JobId)(jobId)) {
            runtime.navigation.openFull(jobId)
          }
        }}
      >
        <Icon name="search" size={16} />
        <input
          {...stylex.props(layout.lookupInput)}
          name="jobId"
          aria-label="Open by job ID"
          placeholder="Open by job ID"
          autoComplete="off"
          required
          maxLength={128}
          pattern={"[a-zA-Z0-9_\\-]+"}
        />
        <button {...stylex.props(layout.lookupGo)} type="submit" aria-label="Open job">
          <Icon name="arrow" size={16} />
        </button>
      </form>
      <select
        {...stylex.props(layout.select)}
        aria-label="Job type"
        value={filters.name ?? ""}
        onChange={(event) =>
          void runtime.run(runtime.filter({ ...filters, name: catalogName(event.target.value) }))
        }
      >
        <option value="">All job types</option>
        {Catalogs.definitions.map((entry) => (
          <option key={entry.catalog.name} value={entry.catalog.name}>
            {jobName(entry.catalog.name)}
          </option>
        ))}
      </select>
      <select
        {...stylex.props(layout.select)}
        aria-label="Resolution"
        value={filters.needsAttention ? "attention" : (filters.resolution ?? "all")}
        onChange={(event) => {
          const value = event.target.value

          void runtime.run(
            runtime.filter({
              ...filters,
              resolution: Schema.is(JobResolutionState)(value) ? value : undefined,
              needsAttention: value === "attention" ? true : undefined
            })
          )
        }}
      >
        <option value="all">All executions</option>
        <option value="attention">Needs attention</option>
        <option value="Open">Open</option>
        <option value="InProgress">In progress</option>
        <option value="Resolved">Resolved</option>
      </select>
    </div>
  )
}
