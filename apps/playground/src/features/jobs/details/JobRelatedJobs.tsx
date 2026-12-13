import type { JobDetail, JobRelatedPage } from "@effect-jobs/playground-contracts/Jobs"
import * as stylex from "@stylexjs/stylex"
import type { JobId } from "effect-jobs/JobId"
import { Badge, Button, Panel } from "../../../ui/Primitives.js"
import { useEvidencePage, type ReadPage } from "./EvidencePage.js"
import { styles } from "./JobRelatedJobs.stylex.js"
import { styles as propertyStyles } from "./PropertyGrid.stylex.js"

export function JobRelatedJobs(props: {
  readonly detail: JobDetail
  readonly read: ReadPage<JobRelatedPage> | undefined
  readonly onRelated: (jobId: JobId) => void
}) {
  const { detail, onRelated } = props
  const { page, controls } = useEvidencePage(detail.related, props.read, "related jobs")

  return (
    <Panel aria-label="Related jobs" {...stylex.props(styles.panel)}>
      <h2 {...stylex.props(propertyStyles.heading)}>Related jobs</h2>
      {page.items.length === 0 && (
        <span {...stylex.props(styles.empty)}>No related jobs retained</span>
      )}
      {page.items.length > 0 && (
        <ul {...stylex.props(styles.list)}>
          {page.items.map((item) => (
            <li key={item.jobId} {...stylex.props(styles.item)}>
              {item.state === null ? (
                <span>
                  <code>{item.jobId}</code> · Not retained
                </span>
              ) : (
                <>
                  <Button
                    {...stylex.props(styles.jobLink)}
                    onClick={() => onRelated(item.jobId)}
                    aria-label={`Open related job ${item.jobId}`}
                  >
                    {item.jobId}
                  </Button>
                  <Badge state={item.state} />
                </>
              )}
              {item.kind && (
                <span>{item.kind === "CorrectedRedrive" ? "Corrected redrive" : "Plain redrive"}</span>
              )}
              {item.kind !== null && !item.sourceAvailable && (
                <span {...stylex.props(styles.empty)}>Source not retained</span>
              )}
            </li>
          ))}
        </ul>
      )}
      {controls}
    </Panel>
  )
}
