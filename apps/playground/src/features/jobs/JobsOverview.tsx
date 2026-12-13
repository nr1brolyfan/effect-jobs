/* oxlint-disable effecttsgo/unstable-api-usage -- Pinned React bindings subscribe to the session registry. */
import { useAtomValue } from "@effect/atom-react"
import * as stylex from "@stylexjs/stylex"
import { Icon } from "../../ui/Primitives.js"
import { layout } from "./Dashboard.stylex.js"
import { classes } from "./DashboardClasses.js"
import type { Runtime } from "./Runtime.js"
import { StatsChart } from "./StatsChart.js"

export const JobsOverview = (props: { readonly runtime: Runtime }) => {
  const stats = useAtomValue(props.runtime.atoms.stats)
  const attention = useAtomValue(props.runtime.atoms.page)?.attentionStats

  return (
    <div {...classes("stats-grid", layout.stats)} role="group" aria-label="All jobs statistics">
      <div {...classes("stat-card", layout.stat)}>
        <span {...stylex.props(layout.statLabel)}>Total jobs</span>
        <strong {...classes("stat-value", layout.statValue)}>{stats?.total ?? "—"}</strong>
        <span {...stylex.props(layout.statNote)}>All executions</span>
        <StatsChart stats={stats} />
      </div>
      <div {...classes("stat-card", layout.stat)}>
        <span {...stylex.props(layout.statLabel)}>
          <Icon name="activity" size={16} />
          In progress
        </span>
        <strong {...classes("stat-value", layout.statValue)}>
          {stats ? stats.Pending + stats.RetryScheduled + stats.Active : "—"}
        </strong>
        <span {...stylex.props(layout.statNote)}>
          {stats && `${stats.Active} active · ${stats.Pending + stats.RetryScheduled} waiting`}
        </span>
      </div>
      <div {...classes("stat-card", layout.stat)}>
        <span {...stylex.props(layout.statLabel)}>
          <Icon name="check" size={16} />
          Completed
        </span>
        <strong {...classes("stat-value", layout.statValue)}>{stats?.Completed ?? "—"}</strong>
        <span {...stylex.props(layout.statNote)}>
          {stats && `${stats.total ? Math.round((stats.Completed * 100) / stats.total) : 0}% of executions`}
        </span>
      </div>
      <button
        type="button"
        {...classes("stat-card", layout.stat, layout.attention)}
        onClick={() => void props.runtime.run(props.runtime.filter({ needsAttention: true }))}
        title="Show all unresolved problem chains"
      >
        <span {...stylex.props(layout.statLabel)}>
          <Icon name="alert" size={16} />
          Needs attention
          <span {...stylex.props(layout.arrow)}>
            <Icon name="arrow" size={16} />
          </span>
        </span>
        <strong {...classes("stat-value", layout.statValue)}>{attention?.needsAttention ?? "—"}</strong>
        <span {...stylex.props(layout.statNote)}>
          {attention && `${attention.Open} open · ${attention.InProgress} in repair`}
        </span>
      </button>
    </div>
  )
}
