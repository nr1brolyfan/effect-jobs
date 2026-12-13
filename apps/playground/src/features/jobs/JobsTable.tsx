/* oxlint-disable effecttsgo/unstable-api-usage -- Pinned React bindings subscribe to the session registry. */
import type { JobProblemRow, JobSummary } from "@effect-jobs/playground-contracts/Jobs"
import { reasons } from "@effect-jobs/playground-contracts/ScenarioFailures"
import { useAtomValue } from "@effect/atom-react"
import * as stylex from "@stylexjs/stylex"
import { DateTime } from "../../ui/DateTime.js"
import { Badge, Icon } from "../../ui/Primitives.js"
import { layout } from "./Dashboard.stylex.js"
import { classes } from "./DashboardClasses.js"
import { jobIcon, jobName, queueName } from "./Design.js"
import { styles } from "./JobsTable.stylex.js"
import type { Runtime } from "./Runtime.js"

export function JobsTable(props: {
  readonly runtime: Runtime
  readonly data: ReadonlyArray<JobSummary>
  readonly problems: ReadonlyArray<JobProblemRow> | undefined
}) {
  const selected = useAtomValue(props.runtime.atoms.selected)

  const renderJob = (job: JobSummary, problem?: JobProblemRow) => {
    const active = selected === job.jobId
    const failure = job.lastFailureCode && reasons.get(job.lastFailureCode)

    return (
      <tr key={job.jobId} {...classes(active ? "selected" : "", styles.row, active && styles.selected)}>
        <td {...stylex.props(styles.cell, styles.identity)}>
          <div {...stylex.props(styles.title)}>
            <span {...stylex.props(styles.icon)}>
              <Icon name={jobIcon(job.catalog.name)} size={17} />
            </span>
            <div {...stylex.props(styles.contract)}>
              <strong
                {...classes("job-name", styles.name)}
                title={`${job.catalog.name} v${job.catalog.version}`}
              >
                {jobName(job.catalog.name)}
              </strong>
              <button
                type="button"
                {...classes("job-id", styles.id)}
                title={job.jobId}
                data-job-id={job.jobId}
                aria-pressed={active}
                onClick={() => void props.runtime.run(props.runtime.select(job.jobId))}
              >
                {job.jobId}
              </button>
            </div>
          </div>
        </td>
        <td {...classes("queue-cell", styles.cell, styles.queue)} title={job.catalog.queue}>
          {queueName(job.catalog.queue)}
        </td>
        <td {...classes("status-cell", styles.cell, styles.status)}>
          <Badge state={job.state} />
          {problem && (
            <div {...stylex.props(styles.resolution)}>
              {problem.problem.state === "InProgress" ? "In repair" : problem.problem.state}
            </div>
          )}
        </td>
        <td
          {...stylex.props(styles.cell, styles.attempts)}
          title="Finalized attempts, not all handler invocations"
        >
          {job.finalizedAttempts}
          <span {...stylex.props(styles.mobile)}> finalized</span>
        </td>
        <td {...classes("updated-cell", styles.cell, styles.updated)}>
          <DateTime value={job.updatedAt} label="Updated" compact />
        </td>
        <td
          {...classes(
            "failure-cell",
            styles.cell,
            styles.failure,
            !!job.lastFailureCode && styles.hasFailure
          )}
        >
          <span
            {...stylex.props(styles.reason, !failure && styles.code)}
            title={job.lastFailureCode ?? undefined}
          >
            {failure?.title ?? job.lastFailureCode ?? "—"}
          </span>
        </td>
      </tr>
    )
  }

  return (
    <div {...classes("table-scroll", styles.container)}>
      <table {...classes("jobs-table", styles.table)} aria-label="Background jobs">
        <thead {...stylex.props(styles.head)}>
          <tr>
            <th {...stylex.props(styles.th, styles.identity)} scope="col">
              Job
            </th>
            <th {...stylex.props(styles.th, styles.queue)} scope="col">
              Queue
            </th>
            <th {...stylex.props(styles.th, styles.status)} scope="col">
              Status
            </th>
            <th {...stylex.props(styles.th, styles.attempts)} scope="col">
              Attempts
            </th>
            <th {...stylex.props(styles.th, styles.updated)} scope="col">
              Updated
            </th>
            <th {...stylex.props(styles.th, styles.failure)} scope="col">
              Last failure
            </th>
          </tr>
        </thead>
        <tbody className="job-list">
          {props.problems
            ? props.problems.map((row) =>
                row.representative ? (
                  renderJob(row.representative, row)
                ) : (
                  <tr key={row.problem.rootJobId}>
                    <td colSpan={6} {...stylex.props(styles.cell)}>
                      Job no longer retained: {row.problem.rootJobId} · {row.problem.state}
                    </td>
                  </tr>
                )
              )
            : props.data.map((job) => renderJob(job))}
        </tbody>
      </table>
      {(props.problems ?? props.data).length === 0 && (
        <div {...classes("empty-state", layout.empty)}>
          <Icon name="jobs" />
          <strong>No matching jobs</strong>
          <span>Check the ID or clear filters to see all executions.</span>
        </div>
      )}
    </div>
  )
}
