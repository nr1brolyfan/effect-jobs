import type { JobDetail, JobRelatedItem, JobRelatedPage } from "@effect-jobs/playground-contracts/Jobs"
import * as stylex from "@stylexjs/stylex"
import { Match } from "effect"
import type { JobId } from "effect-jobs/JobId"
import { useId } from "react"
import { Badge, Icon, Panel } from "../../../ui/Primitives.js"
import { jobIcon, jobName } from "../Design.js"
import { Heading } from "./DetailSection.js"
import { styles as section } from "./DetailSection.stylex.js"
import { useEvidencePage, type ReadPage } from "./EvidencePage.js"
import { styles } from "./JobRelatedJobs.stylex.js"
import { styles as propertyStyles } from "./PropertyGrid.stylex.js"

// A chain shares the original catalog. Only the inspected job's lineage proves
// a direct source; the latest repair need not be its immediate successor.
const relation = (detail: JobDetail, item: JobRelatedItem) =>
  Match.value(item.jobId).pipe(
    Match.when(
      (id) => id === detail.lineage?.originalSourceJobId,
      () => "Direct source"
    ),
    Match.when(
      (id) => id === detail.problem?.rootJobId,
      () => "Original job"
    ),
    Match.when(
      (id) => id === detail.problem?.activeSuccessorJobId,
      () => "Latest redrive"
    ),
    Match.orElse(() => (item.kind ? "Redriven job" : "Same repair chain"))
  )

function RelatedJob(props: {
  readonly detail: JobDetail
  readonly item: JobRelatedItem
  readonly onRelated: (jobId: JobId) => void
}) {
  const { item, detail } = props
  const id = useId()
  const name = detail.job.catalog.name

  const body = (
    <>
      <span {...stylex.props(styles.icon)}>
        <Icon name={jobIcon(name)} size={19} />
      </span>
      <span {...stylex.props(styles.info)}>
        <strong id={id} {...stylex.props(styles.name)}>
          {jobName(name)}
        </strong>
        <span id={`${id}-relation`} {...stylex.props(styles.relation)}>
          {relation(detail, item)}
          {item.kind && (item.kind === "CorrectedRedrive" ? " · Corrected payload" : " · Original payload")}
        </span>
        <code {...stylex.props(styles.id)}>{item.jobId}</code>
      </span>
      <span id={`${id}-state`}>{item.state ? <Badge state={item.state} /> : "Not retained"}</span>
      {item.state && <Icon name="chevron" size={16} />}
    </>
  )

  return item.state ? (
    <button
      {...stylex.props(section.interactive, styles.row)}
      type="button"
      aria-label={`Open related job ${item.jobId}`}
      aria-describedby={`${id} ${id}-relation ${id}-state`}
      onClick={() => props.onRelated(item.jobId)}
    >
      {body}
    </button>
  ) : (
    <div {...stylex.props(styles.row, styles.unavailable)}>{body}</div>
  )
}

export function JobRelatedJobs(props: {
  readonly detail: JobDetail
  readonly read: ReadPage<JobRelatedPage> | undefined
  readonly onRelated: (jobId: JobId) => void
}) {
  const { detail, onRelated } = props
  const { page, controls } = useEvidencePage(detail.related, props.read, "related jobs")

  return (
    <Panel aria-label="Related jobs" {...stylex.props(propertyStyles.panel)}>
      <Heading icon="related" title="Related jobs">
        {page.items.length === 0 && <span {...stylex.props(propertyStyles.term)}>None retained</span>}
      </Heading>
      {page.items.length > 0 && (
        <ul {...stylex.props(styles.list)}>
          {page.items.map((item) => (
            <li key={item.jobId}>
              <RelatedJob detail={detail} item={item} onRelated={onRelated} />
            </li>
          ))}
        </ul>
      )}
      {controls}
    </Panel>
  )
}
